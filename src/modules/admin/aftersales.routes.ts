import { Router } from "express";
import { z } from "zod";
import Razorpay from "razorpay";
import { env } from "../../config/env.js";
import { prisma } from "../../config/database.js";
import { requireAdminManager } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";

/**
 * Returns, exchanges, refunds, reviews and enquiries. Mounted inside adminRouter, after its
 * "/admin" requireAuth + requireAdmin guard, so every route here is already authenticated.
 */
export const adminAfterSalesRouter = Router();
adminAfterSalesRouter.use(
  ["/admin/returns", "/admin/exchanges", "/admin/refunds", "/admin/reviews", "/admin/enquiries"],
  requireAdminManager,
);

const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().trim().max(40).optional(),
});

const orderBrief = { select: { id: true, orderNumber: true, status: true, paymentMethod: true, totalPaise: true, userId: true } } as const;
const orderItemBrief = { select: { id: true, nameSnapshot: true, skuSnapshot: true, sizeSnapshot: true, pricePaise: true, taxPaise: true, quantity: true, variantId: true } } as const;

function guardTransition(map: Record<string, readonly string[]>, from: string, to: string) {
  if (!(map[from] ?? []).includes(to)) {
    throw new HttpError(409, "INVALID_STATUS_TRANSITION", `Cannot move from ${from} to ${to}`);
  }
}

// ---------- Returns ----------

const returnTransitions: Record<string, readonly string[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["RECEIVED", "REJECTED"],
  RECEIVED: ["REFUND_QUEUED"],
  REFUND_QUEUED: [],
  REJECTED: [],
};

adminAfterSalesRouter.get("/admin/returns", async (request, response) => {
  const query = listQuery.parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = query.status ? { status: query.status } : {};
  const [items, total] = await Promise.all([
    prisma.return.findMany({
      where,
      include: { order: orderBrief, items: { include: { orderItem: orderItemBrief } } },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.return.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminAfterSalesRouter.patch("/admin/returns/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    status: z.enum(["APPROVED", "REJECTED", "RECEIVED", "REFUND_QUEUED"]),
    refundPaise: z.coerce.number().int().min(1).max(100_000_000).optional(),
  }).parse(request.body);
  const actorId = request.authUser!.id;

  const updated = await prisma.$transaction(async (tx) => {
    const ret = await tx.return.findUnique({
      where: { id },
      include: { order: true, items: { include: { orderItem: true } } },
    });
    if (!ret) throw new HttpError(404, "RETURN_NOT_FOUND", "Return not found");
    guardTransition(returnTransitions, ret.status, input.status);
    const changed = await tx.return.updateMany({ where: { id, status: ret.status }, data: { status: input.status } });
    if (changed.count !== 1) throw new HttpError(409, "RETURN_CHANGED", "Return changed; reload and try again");

    if (input.status === "RECEIVED") {
      // The goods are back on the shelf.
      for (const item of ret.items) {
        await tx.inventory.update({
          where: { variantId: item.orderItem.variantId },
          data: { stockOnHand: { increment: item.quantity } },
        });
        await tx.inventoryMovement.create({
          data: { variantId: item.orderItem.variantId, quantity: item.quantity, reason: "Customer return received", orderId: ret.orderId, actorId },
        });
      }
    }
    if (input.status === "REFUND_QUEUED") {
      const itemsValue = ret.items.reduce(
        (sum, item) => sum + (item.orderItem.pricePaise + item.orderItem.taxPaise) * item.quantity, 0);
      const alreadyRefunded = await tx.refund.aggregate({
        where: { orderId: ret.orderId, status: { in: ["PENDING", "PROCESSED"] } },
        _sum: { amountPaise: true },
      });
      const refundable = ret.order.totalPaise - (alreadyRefunded._sum.amountPaise ?? 0);
      const amount = Math.min(input.refundPaise ?? itemsValue, refundable);
      if (amount <= 0) throw new HttpError(409, "NOTHING_TO_REFUND", "This order has already been fully refunded");
      await tx.return.update({ where: { id }, data: { refundPaise: amount } });
      await tx.refund.create({ data: { orderId: ret.orderId, amountPaise: amount, reason: `Return ${id.slice(0, 8)}` } });
    }
    return tx.return.findUnique({ where: { id }, include: { order: orderBrief, items: { include: { orderItem: orderItemBrief } } } });
  });
  sendSuccess(response, updated, { message: "Return updated" });
});

// ---------- Exchanges ----------

const exchangeTransitions: Record<string, readonly string[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["COMPLETED", "REJECTED"],
  COMPLETED: [],
  REJECTED: [],
};

adminAfterSalesRouter.get("/admin/exchanges", async (request, response) => {
  const query = listQuery.parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = query.status ? { status: query.status } : {};
  const [items, total] = await Promise.all([
    prisma.exchange.findMany({
      where,
      include: { order: orderBrief, items: { include: { orderItem: orderItemBrief } } },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.exchange.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminAfterSalesRouter.patch("/admin/exchanges/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const { status } = z.object({ status: z.enum(["APPROVED", "REJECTED", "COMPLETED"]) }).parse(request.body);
  const exchange = await prisma.exchange.findUnique({ where: { id } });
  if (!exchange) throw new HttpError(404, "EXCHANGE_NOT_FOUND", "Exchange not found");
  guardTransition(exchangeTransitions, exchange.status, status);
  const changed = await prisma.exchange.updateMany({ where: { id, status: exchange.status }, data: { status } });
  if (changed.count !== 1) throw new HttpError(409, "EXCHANGE_CHANGED", "Exchange changed; reload and try again");
  sendSuccess(response, { id, status }, { message: "Exchange updated" });
});

// ---------- Refunds ----------

adminAfterSalesRouter.get("/admin/refunds", async (request, response) => {
  const query = listQuery.parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = query.status ? { status: query.status } : {};
  const [items, total] = await Promise.all([
    prisma.refund.findMany({
      where,
      include: { order: orderBrief },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.refund.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminAfterSalesRouter.post("/admin/refunds/:id/process", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    // RAZORPAY sends the money back through the gateway; MANUAL records a refund made by bank/UPI/cash.
    mode: z.enum(["RAZORPAY", "MANUAL"]),
    reference: z.string().trim().min(3).max(120).optional(),
  }).parse(request.body);

  // Claim the refund first so a double click can never pay out twice.
  const claimed = await prisma.refund.updateMany({ where: { id, status: "PENDING" }, data: { status: "PROCESSING" } });
  if (claimed.count !== 1) throw new HttpError(409, "REFUND_NOT_PENDING", "This refund is not pending");
  const refund = await prisma.refund.findUniqueOrThrow({ where: { id }, include: { order: { include: { payments: true } } } });

  try {
    let providerId: string;
    if (input.mode === "RAZORPAY") {
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        throw new HttpError(503, "PAYMENT_PROVIDER_UNAVAILABLE", "Razorpay is not configured");
      }
      const paid = refund.order.payments.find((payment) => payment.status === "SUCCESS" && payment.method === "RAZORPAY");
      const paymentId = (paid?.providerPayload as { paymentId?: string } | null)?.paymentId;
      if (!paymentId) throw new HttpError(409, "NO_ONLINE_PAYMENT", "No captured Razorpay payment on this order; use a manual refund");
      const razorpay = new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET });
      const result = await razorpay.payments.refund(paymentId, {
        amount: refund.amountPaise,
        notes: { orderNumber: refund.order.orderNumber, refundId: refund.id },
      });
      providerId = result.id;
    } else {
      if (!input.reference) throw new HttpError(422, "REFERENCE_REQUIRED", "Enter the bank/UPI reference for a manual refund");
      providerId = `manual:${input.reference}:${refund.id.slice(0, 8)}`;
    }

    await prisma.$transaction(async (tx) => {
      await tx.refund.update({ where: { id }, data: { status: "PROCESSED", providerId } });
      const refunded = await tx.refund.aggregate({ where: { orderId: refund.orderId, status: "PROCESSED" }, _sum: { amountPaise: true } });
      if ((refunded._sum.amountPaise ?? 0) >= refund.order.totalPaise) {
        await tx.order.update({ where: { id: refund.orderId }, data: { paymentStatus: "REFUNDED" } });
        await tx.payment.updateMany({ where: { orderId: refund.orderId, status: "SUCCESS" }, data: { status: "REFUNDED" } });
      }
    });
  } catch (error) {
    // Put it back so it can be retried.
    await prisma.refund.update({ where: { id }, data: { status: "PENDING" } });
    if (error instanceof HttpError) throw error;
    request.log.error({ err: error }, "Razorpay refund failed");
    throw new HttpError(502, "REFUND_FAILED", "The payment gateway rejected the refund. Check the Razorpay dashboard.");
  }
  sendSuccess(response, { id, status: "PROCESSED" }, { message: "Refund processed" });
});

adminAfterSalesRouter.post("/admin/refunds/:id/reject", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const changed = await prisma.refund.updateMany({ where: { id, status: "PENDING" }, data: { status: "REJECTED" } });
  if (changed.count !== 1) throw new HttpError(409, "REFUND_NOT_PENDING", "This refund is not pending");
  sendSuccess(response, { id, status: "REJECTED" }, { message: "Refund rejected" });
});

// ---------- Reviews ----------

adminAfterSalesRouter.get("/admin/reviews", async (request, response) => {
  const query = listQuery.parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = query.status ? { status: query.status } : {};
  const [items, total] = await Promise.all([
    prisma.review.findMany({
      where,
      include: {
        product: { select: { id: true, name: true, slug: true } },
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.review.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminAfterSalesRouter.patch("/admin/reviews/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const { status } = z.object({ status: z.enum(["APPROVED", "REJECTED", "PENDING"]) }).parse(request.body);
  sendSuccess(response, await prisma.review.update({ where: { id }, data: { status } }), { message: "Review updated" });
});

adminAfterSalesRouter.delete("/admin/reviews/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const deleted = await prisma.review.deleteMany({ where: { id } });
  if (deleted.count === 0) throw new HttpError(404, "REVIEW_NOT_FOUND", "Review not found");
  sendSuccess(response, { deleted: true }, { message: "Review deleted" });
});

// ---------- Contact enquiries ----------

adminAfterSalesRouter.get("/admin/enquiries", async (request, response) => {
  const query = listQuery.parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = query.status ? { status: query.status } : {};
  const [items, total] = await Promise.all([
    prisma.contactEnquiry.findMany({ where, orderBy: { createdAt: "desc" }, skip: page.skip, take: page.take }),
    prisma.contactEnquiry.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminAfterSalesRouter.patch("/admin/enquiries/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const { status } = z.object({ status: z.enum(["NEW", "IN_PROGRESS", "RESOLVED"]) }).parse(request.body);
  sendSuccess(response, await prisma.contactEnquiry.update({ where: { id }, data: { status } }), { message: "Enquiry updated" });
});
