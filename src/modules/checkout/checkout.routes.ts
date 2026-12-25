import { Router } from "express";
import { z } from "zod";
import crypto from "node:crypto";
import Razorpay from "razorpay";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { requireAuth } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { getStoreSettings, type StoreSettings } from "../settings/store-settings.js";
import { confirmRazorpayPayment, deductStock, reserveStock, safeEqualHex } from "./payment.service.js";

export const checkoutRouter = Router();

const RESERVATION_MINUTES = 30;

/** Shipping and fees come from Admin › Settings, never from constants or the client. */
function shippingFor(subtotalPaise: number, settings: StoreSettings) {
  const free = settings["checkout.freeShippingAbovePaise"] > 0 && subtotalPaise >= settings["checkout.freeShippingAbovePaise"];
  return free ? 0 : settings["checkout.shippingFeePaise"];
}

const pincodeSchema = z.object({ pincode: z.string().regex(/^[1-9][0-9]{5}$/) });
const checkoutSchema = z.object({
  addressId: z.uuid(),
  paymentMethod: z.enum(["RAZORPAY", "COD"]),
});

checkoutRouter.post("/shipping/serviceability", async (request, response) => {
  const { pincode } = pincodeSchema.parse(request.body);
  sendSuccess(response, {
    pincode,
    serviceable: true,
    codAvailable: true,
    estimatedDays: "3-7",
  });
});

checkoutRouter.post("/shipping/rates", requireAuth, async (request, response) => {
  const input = z.object({
    pincode: z.string().regex(/^[1-9][0-9]{5}$/),
    cartValuePaise: z.coerce.number().int().min(0).max(100_000_000),
  }).parse(request.body);
  const settings = await getStoreSettings();
  const shipping = shippingFor(input.cartValuePaise, settings);
  sendSuccess(response, {
    pincode: input.pincode,
    prepaid: settings["checkout.onlinePaymentEnabled"] ? { amountPaise: shipping, estimatedDays: "3-7" } : null,
    cod: settings["checkout.codEnabled"] ? { amountPaise: shipping + settings["checkout.codFeePaise"], estimatedDays: "3-7" } : null,
  });
});

function unitPricePaise(variant: { sellingPaise: number | null; price: unknown }) {
  return variant.sellingPaise ?? Math.round(Number(variant.price) * 100);
}

/** Load the shopper's cart and price it from the database; never trust prices from the client. */
async function loadPricedCart(userId: string, paymentMethod: "RAZORPAY" | "COD") {
  const cart = await prisma.cart.findFirst({
    where: { guestKey: `user:${userId}` },
    include: {
      items: {
        orderBy: { variantId: "asc" }, // consistent lock order across concurrent checkouts
        include: {
          variant: {
            include: { inventory: true, product: { select: { name: true, status: true } } },
          },
        },
      },
    },
  });
  if (!cart || cart.items.length === 0) throw new HttpError(409, "CART_EMPTY", "Cart is empty");

  let subtotalPaise = 0;
  for (const item of cart.items) {
    const { variant } = item;
    if (!variant.isActive || variant.product.status !== "PUBLISHED") {
      throw new HttpError(409, "ITEM_UNAVAILABLE", `${variant.product.name} (${variant.sku}) is no longer available`);
    }
    if (!variant.inventory || variant.inventory.stockOnHand - variant.inventory.reserved < item.quantity) {
      throw new HttpError(409, "INSUFFICIENT_STOCK", `Only limited stock left for ${variant.product.name} (${variant.sku})`);
    }
    const unit = unitPricePaise(variant);
    if (!Number.isSafeInteger(unit) || unit <= 0) {
      throw new HttpError(409, "ITEM_UNAVAILABLE", `${variant.product.name} (${variant.sku}) has no price`);
    }
    subtotalPaise += unit * item.quantity;
  }
  const settings = await getStoreSettings();
  const minOrder = settings["checkout.minOrderPaise"];
  if (minOrder > 0 && subtotalPaise < minOrder) {
    throw new HttpError(409, "BELOW_MINIMUM_ORDER", `Minimum order value is ₹${(minOrder / 100).toFixed(2)}`);
  }
  if (paymentMethod === "COD") {
    if (!settings["checkout.codEnabled"]) throw new HttpError(409, "COD_UNAVAILABLE", "Cash on delivery is not available");
    const codMax = settings["checkout.codMaxOrderPaise"];
    if (codMax > 0 && subtotalPaise > codMax) {
      throw new HttpError(409, "COD_UNAVAILABLE", `Cash on delivery is available up to ₹${(codMax / 100).toFixed(2)}`);
    }
  } else if (!settings["checkout.onlinePaymentEnabled"]) {
    throw new HttpError(409, "ONLINE_PAYMENT_UNAVAILABLE", "Online payment is not available right now");
  }
  const taxRate = settings["checkout.taxPercent"] / 100;
  const taxPaise = Math.round(subtotalPaise * taxRate);
  const shippingPaise = shippingFor(subtotalPaise, settings);
  const codFeePaise = paymentMethod === "COD" ? settings["checkout.codFeePaise"] : 0;
  const totalPaise = subtotalPaise + taxPaise + shippingPaise + codFeePaise;
  return { cart, subtotalPaise, taxPaise, shippingPaise, codFeePaise, totalPaise, taxRate };
}

checkoutRouter.post("/checkout/summary", requireAuth, async (request, response) => {
  const input = checkoutSchema.parse(request.body);
  const address = await prisma.address.findFirst({
    where: { id: input.addressId, userId: request.authUser!.id },
  });
  if (!address) throw new HttpError(404, "ADDRESS_NOT_FOUND", "Address not found");
  const { cart: _cart, taxRate: _taxRate, ...totals } = await loadPricedCart(request.authUser!.id, input.paymentMethod);
  sendSuccess(response, { ...totals, address });
});

checkoutRouter.post("/checkout/order", requireAuth, async (request, response) => {
  const input = checkoutSchema.parse(request.body);
  const userId = request.authUser!.id;
  const rawKey = request.headers["idempotency-key"];
  const idempotencyKey = typeof rawKey === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(rawKey)
    ? `${userId}:${rawKey}` // scoped per user so one shopper can never read another's order
    : null;
  if (idempotencyKey) {
    const existing = await prisma.order.findFirst({ where: { idempotencyKey, userId }, include: { items: true } });
    if (existing) {
      sendSuccess(response, existing, { message: "Order already created" });
      return;
    }
  }

  const address = await prisma.address.findFirst({ where: { id: input.addressId, userId } });
  if (!address) throw new HttpError(404, "ADDRESS_NOT_FOUND", "Address not found");
  const priced = await loadPricedCart(userId, input.paymentMethod);
  const isCod = input.paymentMethod === "COD";

  const order = await prisma.$transaction(async (tx) => {
    for (const item of priced.cart.items) {
      const held = isCod
        ? await deductStock(tx, item.variantId, item.quantity)
        : await reserveStock(tx, item.variantId, item.quantity);
      if (!held) {
        throw new HttpError(409, "INSUFFICIENT_STOCK", `${item.variant.product.name} (${item.variant.sku}) just sold out`);
      }
    }
    const created = await tx.order.create({
      data: {
        // KF-YYMMDD-XXXXXX: Kalpaman prefix, order date (IST), 6 random characters. 16 characters in all.
        orderNumber: `KF-${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(2, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        userId,
        paymentMethod: input.paymentMethod,
        subtotalPaise: priced.subtotalPaise,
        taxPaise: priced.taxPaise,
        // The COD handling fee is a charge, so it belongs with shipping, not in discounts.
        shippingPaise: priced.shippingPaise + priced.codFeePaise,
        discountPaise: 0,
        totalPaise: priced.totalPaise,
        addressSnapshot: address,
        paymentStatus: "PENDING",
        codPending: isCod,
        idempotencyKey,
        status: isCod ? "CONFIRMED" : "PENDING_PAYMENT",
        items: {
          create: priced.cart.items.map((item) => {
            const unit = unitPricePaise(item.variant);
            return {
              variantId: item.variantId,
              nameSnapshot: item.variant.product.name,
              skuSnapshot: item.variant.sku,
              sizeSnapshot: item.variant.size,
              colourSnapshot: item.variant.colour,
              pricePaise: unit,
              taxPaise: Math.round(unit * priced.taxRate),
              unitCostPaise: item.variant.unitCost ? Math.round(Number(item.variant.unitCost) * 100) : 0,
              quantity: item.quantity,
            };
          }),
        },
        statusHistory: {
          create: { toStatus: isCod ? "CONFIRMED" : "PENDING_PAYMENT", note: isCod ? "Cash on delivery order placed" : "Awaiting online payment", actorId: userId },
        },
      },
      include: { items: true },
    });
    await tx.stockReservation.createMany({
      data: priced.cart.items.map((item) => ({
        variantId: item.variantId,
        quantity: item.quantity,
        orderId: created.id,
        status: isCod ? "CONSUMED" : "ACTIVE",
        expiresAt: new Date(Date.now() + RESERVATION_MINUTES * 60 * 1000),
      })),
    });
    if (isCod) {
      await tx.inventoryMovement.createMany({
        data: priced.cart.items.map((item) => ({
          variantId: item.variantId,
          quantity: -item.quantity,
          reason: "Cash on delivery order placed",
          orderId: created.id,
        })),
      });
    }
    await tx.cartItem.deleteMany({ where: { cartId: priced.cart.id } });
    return created;
  });
  sendSuccess(response, order, { status: 201, message: "Order created successfully" });
});

checkoutRouter.post("/payments/create", requireAuth, async (request, response) => {
  const { orderId } = z.object({ orderId: z.uuid() }).parse(request.body);
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new HttpError(503, "PAYMENT_PROVIDER_UNAVAILABLE", "Online payment is not available right now");
  }
  const order = await prisma.order.findFirst({ where: { id: orderId, userId: request.authUser!.id } });
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
  if (order.paymentMethod !== "RAZORPAY" || order.status !== "PENDING_PAYMENT") {
    throw new HttpError(409, "ORDER_NOT_PAYABLE", "This order is not awaiting online payment");
  }

  // Reuse the open Razorpay order if the shopper retries, instead of creating one per click.
  const pending = await prisma.payment.findFirst({
    where: { orderId: order.id, method: "RAZORPAY", status: { in: ["PENDING", "FAILED"] }, amountPaise: order.totalPaise },
    orderBy: { createdAt: "desc" },
  });
  let providerOrderId = pending?.providerId ?? null;
  if (!providerOrderId) {
    const razorpay = new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET });
    const providerOrder = await razorpay.orders.create({
      amount: order.totalPaise,
      currency: "INR",
      receipt: order.orderNumber.slice(0, 40),
    });
    providerOrderId = providerOrder.id;
    await prisma.payment.create({
      data: {
        orderId: order.id,
        method: "RAZORPAY",
        providerId: providerOrderId,
        amountPaise: order.totalPaise,
        status: "PENDING",
      },
    });
  }
  sendSuccess(response, {
    keyId: env.RAZORPAY_KEY_ID,
    providerOrderId,
    amountPaise: order.totalPaise,
    currency: "INR",
    orderNumber: order.orderNumber,
  }, { message: "Payment order created" });
});

checkoutRouter.post("/payments/verify", requireAuth, async (request, response) => {
  const input = z.object({
    orderId: z.uuid(),
    providerOrderId: z.string().min(1).max(100),
    providerPaymentId: z.string().min(1).max(100),
    signature: z.string().min(1).max(200),
  }).parse(request.body);
  if (!env.RAZORPAY_KEY_SECRET) throw new HttpError(503, "PAYMENT_PROVIDER_UNAVAILABLE", "Online payment is not available right now");
  const expected = crypto.createHmac("sha256", env.RAZORPAY_KEY_SECRET)
    .update(`${input.providerOrderId}|${input.providerPaymentId}`)
    .digest("hex");
  if (!safeEqualHex(expected, input.signature)) {
    throw new HttpError(400, "INVALID_PAYMENT_SIGNATURE", "Payment signature is invalid");
  }
  const order = await prisma.order.findFirst({ where: { id: input.orderId, userId: request.authUser!.id } });
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
  const payment = await prisma.payment.findFirst({ where: { orderId: order.id, providerId: input.providerOrderId } });
  if (!payment) throw new HttpError(404, "PAYMENT_NOT_FOUND", "Payment not found");

  const result = await confirmRazorpayPayment(input.providerOrderId, input.providerPaymentId);
  if (!result.confirmed) {
    throw new HttpError(409, "ORDER_EXPIRED", "Payment received, but the order had expired. A full refund has been queued.");
  }
  sendSuccess(response, { verified: true, orderId: order.id }, { message: "Payment verified" });
});
