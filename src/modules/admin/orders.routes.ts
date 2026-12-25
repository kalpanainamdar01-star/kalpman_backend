/** Order list, status workflow (with stock release/refunds on cancel) and payments. */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";
import { requireAdminManager } from "../../middleware/auth.js";
import { releaseOrderStock } from "../checkout/payment.service.js";
import { getStoreSettings } from "../settings/store-settings.js";

export const adminOrdersRouter = Router();

adminOrdersRouter.get("/admin/orders", requireAdminManager, async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["PENDING_PAYMENT", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "DELIVERED", "CANCELLED"]).optional(),
    search: z.string().trim().max(100).optional(),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.search ? { orderNumber: { contains: query.search, mode: "insensitive" as const } } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: {
        items: true,
        statusHistory: { orderBy: { createdAt: "desc" } },
        shipments: { orderBy: { createdAt: "asc" } },
        invoice: { select: { id: true, invoiceNumber: true, createdAt: true } },
        payments: {
          select: {
            id: true,
            method: true,
            provider: true,
            providerId: true,
            amountPaise: true,
            currency: true,
            status: true,
            feePaise: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.order.count({ where }),
  ]);
  const userIds = [...new Set(items.flatMap((order) => order.userId ? [order.userId] : []))];
  const users = userIds.length > 0
    ? await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, email: true, name: true, phone: true },
    })
    : [];
  const usersById = new Map(users.map((user) => [user.id, user]));
  sendSuccess(
    response,
    items.map((order) => ({ ...order, user: order.userId ? usersById.get(order.userId) ?? null : null })),
    { meta: { ...page.meta, total } },
  );
});

const allowedOrderTransitions: Record<string, readonly string[]> = {
  PENDING_PAYMENT: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PROCESSING", "CANCELLED"],
  PROCESSING: ["PACKED", "CANCELLED"],
  PACKED: ["SHIPPED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

adminOrdersRouter.patch("/admin/orders/:id/status", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    status: z.enum(["PENDING_PAYMENT", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "DELIVERED", "CANCELLED"]),
    note: z.string().trim().max(500).optional(),
    // Courier details, entered when the order is marked shipped; the customer sees them in My orders.
    courier: z.string().trim().max(60).optional(),
    awb: z.string().trim().max(60).optional(),
    trackingUrl: z.union([z.literal(""), z.url({ protocol: /^https?$/ })]).optional(),
  }).parse(request.body);
  // Seller details for the invoice, read before the transaction (cached settings).
  const store = input.status === "SHIPPED" || input.status === "DELIVERED" ? await getStoreSettings() : null;
  const updated = await prisma.$transaction(async (transaction) => {
    const order = await transaction.order.findUnique({
      where: { id },
      select: { id: true, status: true, paymentStatus: true, paymentMethod: true },
    });
    if (!order) throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
    if (!allowedOrderTransitions[order.status].includes(input.status)) {
      throw new HttpError(409, "INVALID_ORDER_TRANSITION", `Order cannot transition from ${order.status} to ${input.status}`);
    }
    if (input.status === "CONFIRMED" && order.paymentStatus !== "SUCCESS" && order.paymentMethod !== "COD") {
      throw new HttpError(409, "PAYMENT_NOT_CONFIRMED", "Only paid or cash-on-delivery orders may be confirmed");
    }
    const changed = await transaction.order.updateMany({
      where: { id, status: order.status, paymentStatus: order.paymentStatus },
      data: { status: input.status },
    });
    if (changed.count !== 1) {
      throw new HttpError(409, "ORDER_STATUS_CHANGED", "Order status changed; reload and try again");
    }
    if (input.status === "CANCELLED") {
      // Releases held stock and restocks units already deducted (cash-on-delivery orders).
      await releaseOrderStock(transaction, id, request.authUser!.id, "Order cancelled by admin");
      await transaction.order.update({ where: { id }, data: { codPending: false } });
      await transaction.payment.updateMany({ where: { orderId: id, status: "PENDING" }, data: { status: "FAILED" } });
      if (order.paymentStatus === "SUCCESS") {
        // Money was taken: queue a full refund for the After-sales › Refunds screen.
        const full = await transaction.order.findUniqueOrThrow({ where: { id }, select: { totalPaise: true } });
        await transaction.refund.create({ data: { orderId: id, amountPaise: full.totalPaise, reason: input.note ?? "Cancelled by store" } });
      } else {
        await transaction.order.update({ where: { id }, data: { paymentStatus: "FAILED" } });
      }
    }
    if (input.status === "SHIPPED" && (input.courier || input.awb || input.trackingUrl)) {
      if (input.awb && await transaction.shipment.findUnique({ where: { awb: input.awb } })) {
        throw new HttpError(409, "AWB_IN_USE", "This tracking number is already used on another shipment");
      }
      await transaction.shipment.create({
        data: {
          orderId: id,
          provider: input.courier || "Courier",
          awb: input.awb || null,
          trackingUrl: input.trackingUrl || null,
          status: "SHIPPED",
        },
      });
    }
    if (input.status === "DELIVERED") {
      await transaction.shipment.updateMany({ where: { orderId: id }, data: { status: "DELIVERED" } });
    }
    if (store && !(await transaction.invoice.findUnique({ where: { orderId: id } }))) {
      // The tax invoice is issued when the order is dispatched (or on delivery for older orders).
      const full = await transaction.order.findUniqueOrThrow({
        where: { id },
        select: { orderNumber: true, addressSnapshot: true, subtotalPaise: true, taxPaise: true, shippingPaise: true, totalPaise: true },
      });
      await transaction.invoice.create({
        data: {
          orderId: id,
          // GST invoice numbers may have at most 16 characters: INV- + the order number's date and code.
          invoiceNumber: "INV-" + full.orderNumber.replace(/^[A-Z]+-/, "").replace(/-/g, "").slice(-12),
          sellerSnapshot: {
            name: store["store.name"], legalName: store["store.legalName"], gstin: store["store.gstin"],
            state: store["store.state"], address: store["store.address"],
            email: store["store.supportEmail"], phone: store["store.supportPhone"],
          },
          addressSnapshot: full.addressSnapshot ?? {},
          subtotalPaise: full.subtotalPaise,
          taxPaise: full.taxPaise,
          shippingPaise: full.shippingPaise,
          totalPaise: full.totalPaise,
        },
      });
    }
    if (input.status === "DELIVERED" && order.paymentMethod === "COD" && order.paymentStatus === "PENDING") {
      // Cash was collected on delivery.
      await transaction.order.update({ where: { id }, data: { paymentStatus: "SUCCESS", codPending: false } });
      const total = await transaction.order.findUniqueOrThrow({ where: { id }, select: { totalPaise: true } });
      await transaction.payment.create({
        data: { orderId: id, method: "COD", provider: "cod", amountPaise: total.totalPaise, status: "SUCCESS" },
      });
    }
    await transaction.orderStatusHistory.create({
      data: {
        orderId: id,
        fromStatus: order.status,
        toStatus: input.status,
        note: input.note,
        actorId: request.authUser!.id,
      },
    });
    return transaction.order.findUnique({
      where: { id },
      include: { statusHistory: { orderBy: { createdAt: "desc" } } },
    });
  });
  sendSuccess(response, updated, { message: "Order status updated successfully" });
});

adminOrdersRouter.get("/admin/payments", requireAdminManager, async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["PENDING", "SUCCESS", "FAILED", "EXPIRED", "REFUNDED"]).optional(),
    method: z.enum(["RAZORPAY", "COD"]).optional(),
    orderId: z.uuid().optional(),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.method ? { method: query.method } : {}),
    ...(query.orderId ? { orderId: query.orderId } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      select: {
        id: true,
        orderId: true,
        method: true,
        provider: true,
        providerId: true,
        amountPaise: true,
        currency: true,
        status: true,
        feePaise: true,
        createdAt: true,
        updatedAt: true,
        order: { select: { id: true, orderNumber: true, status: true, paymentStatus: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.payment.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});
