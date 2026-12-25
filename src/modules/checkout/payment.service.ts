import crypto from "node:crypto";
import type { RequestHandler } from "express";
import type { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { HttpError } from "../../utils/http-error.js";

type Tx = Prisma.TransactionClient;

/** Constant-time comparison that does not throw when lengths differ. */
export function safeEqualHex(expected: string, received: string) {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Atomically hold stock for an unpaid order. The WHERE clause makes the check and the
 * increment one statement, so two concurrent checkouts can never both take the last unit.
 */
export async function reserveStock(tx: Tx, variantId: string, quantity: number) {
  const changed = await tx.$executeRaw`
    UPDATE "inventory" SET "reserved" = "reserved" + ${quantity}, "updated_at" = now()
    WHERE "variant_id" = ${variantId}::uuid AND "stock_on_hand" - "reserved" >= ${quantity}`;
  return changed === 1;
}

/** Atomically deduct stock immediately (cash-on-delivery orders). */
export async function deductStock(tx: Tx, variantId: string, quantity: number) {
  const changed = await tx.$executeRaw`
    UPDATE "inventory" SET "stock_on_hand" = "stock_on_hand" - ${quantity}, "updated_at" = now()
    WHERE "variant_id" = ${variantId}::uuid AND "stock_on_hand" - "reserved" >= ${quantity}`;
  return changed === 1;
}

/**
 * Give an order's stock back: held stock is un-reserved, already-deducted stock is restocked.
 * Only call for orders that have not shipped.
 */
export async function releaseOrderStock(tx: Tx, orderId: string, actorId: string | null, reason: string) {
  const reservations = await tx.stockReservation.findMany({
    where: { orderId, status: { in: ["ACTIVE", "CONSUMED"] } },
  });
  for (const reservation of reservations) {
    if (reservation.status === "ACTIVE") {
      await tx.$executeRaw`
        UPDATE "inventory" SET "reserved" = GREATEST("reserved" - ${reservation.quantity}, 0), "updated_at" = now()
        WHERE "variant_id" = ${reservation.variantId}::uuid`;
    } else {
      await tx.inventory.update({
        where: { variantId: reservation.variantId },
        data: { stockOnHand: { increment: reservation.quantity } },
      });
      await tx.inventoryMovement.create({
        data: { variantId: reservation.variantId, quantity: reservation.quantity, reason, orderId, actorId },
      });
    }
  }
  await tx.stockReservation.updateMany({
    where: { orderId, status: { in: ["ACTIVE", "CONSUMED"] } },
    data: { status: "RELEASED" },
  });
}

/** Turn an order's held stock into a real deduction once it has been paid for. */
async function consumeOrderReservations(tx: Tx, orderId: string) {
  const reservations = await tx.stockReservation.findMany({ where: { orderId, status: "ACTIVE" } });
  for (const reservation of reservations) {
    await tx.$executeRaw`
      UPDATE "inventory"
      SET "stock_on_hand" = "stock_on_hand" - ${reservation.quantity},
          "reserved" = GREATEST("reserved" - ${reservation.quantity}, 0),
          "updated_at" = now()
      WHERE "variant_id" = ${reservation.variantId}::uuid`;
    await tx.inventoryMovement.create({
      data: { variantId: reservation.variantId, quantity: -reservation.quantity, reason: "Online order paid", orderId },
    });
  }
  await tx.stockReservation.updateMany({ where: { orderId, status: "ACTIVE" }, data: { status: "CONSUMED" } });
}

export type ConfirmResult = { orderId: string; confirmed: boolean; alreadyProcessed: boolean };

/**
 * Record a captured Razorpay payment. Safe to call any number of times, from the browser
 * callback and from the webhook at once: only the first call changes anything.
 */
export async function confirmRazorpayPayment(
  providerOrderId: string,
  providerPaymentId: string,
  amountPaise?: number,
): Promise<ConfirmResult> {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { providerId: providerOrderId } });
    if (!payment) throw new HttpError(404, "PAYMENT_NOT_FOUND", "Payment not found");
    if (amountPaise !== undefined && amountPaise !== payment.amountPaise) {
      throw new HttpError(400, "PAYMENT_AMOUNT_MISMATCH", "Paid amount does not match the order total");
    }
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: { in: ["PENDING", "FAILED"] } },
      data: { status: "SUCCESS", providerPayload: { paymentId: providerPaymentId } },
    });
    if (claimed.count === 0) {
      return { orderId: payment.orderId, confirmed: true, alreadyProcessed: true };
    }

    const confirmed = await tx.order.updateMany({
      where: { id: payment.orderId, status: "PENDING_PAYMENT" },
      data: { status: "CONFIRMED", paymentStatus: "SUCCESS" },
    });
    if (confirmed.count === 1) {
      await consumeOrderReservations(tx, payment.orderId);
      await tx.orderStatusHistory.create({
        data: { orderId: payment.orderId, fromStatus: "PENDING_PAYMENT", toStatus: "CONFIRMED", note: "Online payment received" },
      });
      return { orderId: payment.orderId, confirmed: true, alreadyProcessed: false };
    }

    // The order expired or was cancelled before the money arrived: keep the record and
    // queue a refund rather than shipping goods whose stock was already released.
    await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: "SUCCESS" } });
    await tx.refund.create({
      data: { orderId: payment.orderId, amountPaise: payment.amountPaise, reason: "Payment received after the order was cancelled or expired" },
    });
    return { orderId: payment.orderId, confirmed: false, alreadyProcessed: false };
  });
}

/** Cancel unpaid online orders whose stock hold has run out, returning the stock. */
export async function expireStaleOrders() {
  const stale = await prisma.order.findMany({
    where: {
      status: "PENDING_PAYMENT",
      paymentMethod: "RAZORPAY",
      createdAt: { lt: new Date(Date.now() - 30 * 60 * 1000) },
    },
    select: { id: true },
    take: 100,
  });
  for (const { id } of stale) {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.order.updateMany({
        where: { id, status: "PENDING_PAYMENT" },
        data: { status: "CANCELLED", paymentStatus: "EXPIRED" },
      });
      if (changed.count !== 1) return;
      await releaseOrderStock(tx, id, null, "Unpaid order expired");
      await tx.payment.updateMany({ where: { orderId: id, status: "PENDING" }, data: { status: "EXPIRED" } });
      await tx.orderStatusHistory.create({
        data: { orderId: id, fromStatus: "PENDING_PAYMENT", toStatus: "CANCELLED", note: "Payment not completed in time" },
      });
    });
  }
}

/** POST /api/v1/payments/webhook — receives a raw Buffer body (see app.ts). */
export const razorpayWebhook: RequestHandler = async (request, response) => {
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    throw new HttpError(503, "PAYMENT_PROVIDER_UNAVAILABLE", "Razorpay webhook is not configured");
  }
  const signature = request.headers["x-razorpay-signature"];
  const body = request.body;
  if (typeof signature !== "string" || !Buffer.isBuffer(body)) {
    throw new HttpError(400, "INVALID_WEBHOOK", "Missing webhook signature or body");
  }
  const expected = crypto.createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(body).digest("hex");
  if (!safeEqualHex(expected, signature)) {
    throw new HttpError(400, "INVALID_WEBHOOK_SIGNATURE", "Webhook signature is invalid");
  }

  let event: { event?: string; payload?: { payment?: { entity?: { id?: string; order_id?: string; amount?: number } } } };
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "INVALID_WEBHOOK", "Webhook body is not valid JSON");
  }
  const entity = event.payload?.payment?.entity;
  if ((event.event === "payment.captured" || event.event === "order.paid") && entity?.id && entity.order_id) {
    try {
      await confirmRazorpayPayment(entity.order_id, entity.id, entity.amount);
    } catch (error) {
      // A payment we never created (e.g. another app on the same Razorpay account) is not an error to retry.
      if (!(error instanceof HttpError && error.code === "PAYMENT_NOT_FOUND")) throw error;
    }
  }
  response.json({ success: true });
};
