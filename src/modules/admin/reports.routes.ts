/** Dashboard and report summaries. */
import { Router } from "express";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { requireAdminManager } from "../../middleware/auth.js";

export const adminReportsRouter = Router();

adminReportsRouter.get("/admin/dashboard/summary", async (_request, response) => {
  const [products, variants, inventory, orders, pendingReturns] = await Promise.all([
    prisma.product.count({ where: { status: "PUBLISHED" } }),
    prisma.productVariant.count({ where: { isActive: true } }),
    prisma.inventory.aggregate({ _sum: { stockOnHand: true, reserved: true } }),
    prisma.order.aggregate({ _count: true, _sum: { totalPaise: true } }),
    prisma.return.count({ where: { status: "REQUESTED" } }),
  ]);
  sendSuccess(response, {
    publishedProducts: products,
    activeVariants: variants,
    stockOnHand: inventory._sum.stockOnHand ?? 0,
    reserved: inventory._sum.reserved ?? 0,
    orders: orders._count,
    grossSalesPaise: orders._sum.totalPaise ?? 0,
    pendingReturns,
  });
});

adminReportsRouter.get("/admin/reports/summary", requireAdminManager, async (_request, response) => {
  const [orders, orderStatuses, successfulPayments, customers, activeBanners] = await Promise.all([
    prisma.order.aggregate({ _count: { _all: true }, _sum: { totalPaise: true } }),
    prisma.order.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.payment.aggregate({
      where: { status: "SUCCESS" },
      _count: { _all: true },
      _sum: { amountPaise: true },
    }),
    prisma.user.count({ where: { role: "CUSTOMER" } }),
    prisma.banner.count({ where: { status: "PUBLISHED" } }),
  ]);
  sendSuccess(response, {
    orderCount: orders._count._all,
    grossOrderValuePaise: orders._sum.totalPaise ?? 0,
    ordersByStatus: Object.fromEntries(orderStatuses.map((entry) => [entry.status, entry._count._all])),
    successfulPaymentCount: successfulPayments._count._all,
    successfulPaymentValuePaise: successfulPayments._sum.amountPaise ?? 0,
    customerCount: customers,
    publishedBannerCount: activeBanners,
  });
});
