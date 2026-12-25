import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { requireAuth } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";
import { releaseOrderStock } from "../checkout/payment.service.js";
import { getStoreSettings } from "../settings/store-settings.js";

export const ordersRouter = Router();
// Scope auth to this router's own paths; a bare .use() would also lock every public
// route registered after this router.
ordersRouter.use(["/orders", "/returns", "/exchanges"], requireAuth);

// Never send provider payloads or internal cost data to the shopper.
const customerPaymentSelect = { id: true, method: true, amountPaise: true, currency: true, status: true, createdAt: true } as const;
// Shipments carry courier charges (our cost), so only tracking fields are shown.
const customerShipmentSelect = { id: true, provider: true, awb: true, status: true, trackingUrl: true, createdAt: true } as const;
const customerItemSelect = {
  id: true, variantId: true, nameSnapshot: true, skuSnapshot: true, sizeSnapshot: true,
  colourSnapshot: true, pricePaise: true, taxPaise: true, quantity: true,
  // HSN code for the tax invoice (read from the product, as order items don't store it).
  variant: { select: { product: { select: { hsn: true } } } },
} as const;

ordersRouter.get("/orders", async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = { userId: request.authUser!.id };
  const [items, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: { items: { select: customerItemSelect }, payments: { select: customerPaymentSelect }, shipments: { select: customerShipmentSelect }, invoice: true },
      omit: { idempotencyKey: true },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.order.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

ordersRouter.get("/orders/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const order = await prisma.order.findFirst({
    where: { id, userId: request.authUser!.id },
    include: {
      items: { select: customerItemSelect },
      payments: { select: customerPaymentSelect },
      shipments: { select: customerShipmentSelect },
      statusHistory: { select: { toStatus: true, note: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      // Refund progress for cancelled or returned paid orders (no provider details).
      refunds: { select: { id: true, amountPaise: true, status: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      invoice: true,
    },
    omit: { idempotencyKey: true },
  });
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
  sendSuccess(response, order);
});

ordersRouter.get("/orders/:id/tracking", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const order = await prisma.order.findFirst({
    where: { id, userId: request.authUser!.id },
    include: { shipments: { select: customerShipmentSelect } },
  });
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
  sendSuccess(response, order.shipments);
});

ordersRouter.get("/orders/:id/invoice", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const order = await prisma.order.findFirst({
    where: { id, userId: request.authUser!.id },
    include: { invoice: true },
  });
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
  if (!order.invoice) throw new HttpError(404, "INVOICE_NOT_FOUND", "Invoice not found");
  sendSuccess(response, order.invoice);
});

const CUSTOMER_CANCELLABLE = ["PENDING_PAYMENT", "CONFIRMED", "PROCESSING"] as const;

ordersRouter.post("/orders/:id/cancel", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const userId = request.authUser!.id;
  const result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({ where: { id, userId } });
    if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
    // Conditional update: a concurrent ship/cancel/payment cannot slip in between check and write.
    const changed = await tx.order.updateMany({
      where: { id, userId, status: { in: [...CUSTOMER_CANCELLABLE] } },
      data: {
        status: "CANCELLED",
        ...(order.paymentStatus === "SUCCESS" ? {} : { paymentStatus: "FAILED", codPending: false }),
      },
    });
    if (changed.count !== 1) {
      throw new HttpError(409, "ORDER_CANNOT_BE_CANCELLED", "Order cannot be cancelled in its current state");
    }
    await releaseOrderStock(tx, id, userId, "Order cancelled by customer");
    await tx.payment.updateMany({ where: { orderId: id, status: "PENDING" }, data: { status: "FAILED" } });
    let refundQueued = false;
    if (order.paymentStatus === "SUCCESS") {
      await tx.refund.create({ data: { orderId: id, amountPaise: order.totalPaise, reason: "Cancelled by customer" } });
      refundQueued = true;
    }
    await tx.orderStatusHistory.create({
      data: { orderId: id, fromStatus: order.status, toStatus: "CANCELLED", note: "Cancelled by customer", actorId: userId },
    });
    return { cancelled: true, refundQueued };
  });
  sendSuccess(response, result, {
    message: result.refundQueued ? "Order cancelled. Your refund has been queued." : "Order cancelled",
  });
});

/** Ensure every requested line belongs to the order and quantities do not exceed what was bought. */
async function assertAfterSalesItems(
  orderId: string,
  items: Array<{ orderItemId: string; quantity: number }>,
) {
  const orderItems = await prisma.orderItem.findMany({ where: { orderId } });
  const byId = new Map(orderItems.map((item) => [item.id, item]));
  const requested = new Map<string, number>();
  for (const item of items) {
    const orderItem = byId.get(item.orderItemId);
    if (!orderItem) throw new HttpError(422, "INVALID_ORDER_ITEM", "An item does not belong to this order");
    const total = (requested.get(item.orderItemId) ?? 0) + item.quantity;
    if (total > orderItem.quantity) {
      throw new HttpError(422, "INVALID_QUANTITY", `You can request at most ${orderItem.quantity} of ${orderItem.nameSnapshot}`);
    }
    requested.set(item.orderItemId, total);
  }
}

async function loadDeliveredOrder(orderId: string, userId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, userId } });
  if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
  if (order.status !== "DELIVERED") {
    throw new HttpError(409, "ORDER_NOT_DELIVERED", "Returns and exchanges are available after delivery");
  }
  const windowDays = (await getStoreSettings())["store.returnWindowDays"];
  const delivered = await prisma.orderStatusHistory.findFirst({
    where: { orderId, toStatus: "DELIVERED" },
    orderBy: { createdAt: "desc" },
  });
  const deliveredAt = delivered?.createdAt ?? order.updatedAt;
  if (windowDays === 0 || Date.now() - deliveredAt.getTime() > windowDays * 24 * 60 * 60 * 1000) {
    throw new HttpError(409, "RETURN_WINDOW_CLOSED", windowDays === 0
      ? "This store does not accept returns or exchanges"
      : `Returns and exchanges are accepted within ${windowDays} days of delivery`);
  }
  const open = await prisma.$transaction([
    prisma.return.count({ where: { orderId, status: { in: ["REQUESTED", "APPROVED"] } } }),
    prisma.exchange.count({ where: { orderId, status: { in: ["REQUESTED", "APPROVED"] } } }),
  ]);
  if (open[0] + open[1] > 0) {
    throw new HttpError(409, "REQUEST_ALREADY_OPEN", "A return or exchange is already open for this order");
  }
  return order;
}

const afterSalesItem = z.object({ orderItemId: z.uuid(), quantity: z.coerce.number().int().min(1).max(100) });

ordersRouter.post("/returns", async (request, response) => {
  const input = z.object({
    orderId: z.uuid(),
    reason: z.string().trim().min(1).max(500),
    items: z.array(afterSalesItem).min(1).max(50),
  }).parse(request.body);
  await loadDeliveredOrder(input.orderId, request.authUser!.id);
  await assertAfterSalesItems(input.orderId, input.items);
  const created = await prisma.return.create({
    data: {
      orderId: input.orderId,
      reason: input.reason,
      items: { create: input.items.map((item) => ({ orderItemId: item.orderItemId, quantity: item.quantity })) },
    },
    include: { items: true },
  });
  sendSuccess(response, created, { status: 201, message: "Return requested" });
});

ordersRouter.get("/returns", async (request, response) => {
  const returns = await prisma.return.findMany({
    where: { order: { userId: request.authUser!.id } },
    include: { items: true, order: { select: { id: true, orderNumber: true, status: true } } },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  sendSuccess(response, returns);
});

ordersRouter.post("/exchanges", async (request, response) => {
  const input = z.object({
    orderId: z.uuid(),
    items: z.array(afterSalesItem.extend({ replacementVariantId: z.uuid() })).min(1).max(50),
  }).parse(request.body);
  await loadDeliveredOrder(input.orderId, request.authUser!.id);
  await assertAfterSalesItems(input.orderId, input.items);
  const replacementIds = [...new Set(input.items.map((item) => item.replacementVariantId))];
  const available = await prisma.productVariant.count({
    where: { id: { in: replacementIds }, isActive: true, product: { status: "PUBLISHED" } },
  });
  if (available !== replacementIds.length) {
    throw new HttpError(422, "INVALID_REPLACEMENT", "A replacement item is not available");
  }
  const exchange = await prisma.exchange.create({
    data: {
      orderId: input.orderId,
      items: { create: input.items },
    },
    include: { items: true },
  });
  sendSuccess(response, exchange, { status: 201, message: "Exchange requested" });
});
