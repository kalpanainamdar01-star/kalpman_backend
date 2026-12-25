import { Router } from "express";
import { z } from "zod";
import * as productController from "./product.controller.js";
import { prisma } from "../../../config/database.js";
import { requireAuth } from "../../../middleware/auth.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { HttpError } from "../../../utils/http-error.js";

export const productRouter = Router();

productRouter.get("/search", productController.searchProducts);
productRouter.get("/", productController.listProducts);

/** Units sold per published product, from orders that went through (not unpaid or cancelled); highest first. */
productRouter.get("/bestsellers", async (request, response) => {
  const limit = z.coerce.number().int().min(1).max(50).default(12).parse(request.query.limit);
  const sold = await prisma.orderItem.groupBy({
    by: ["variantId"],
    where: { order: { status: { in: ["CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "DELIVERED"] } } },
    _sum: { quantity: true },
  });
  const variants = sold.length
    ? await prisma.productVariant.findMany({
        where: { id: { in: sold.map((row) => row.variantId) }, product: { status: "PUBLISHED" } },
        select: { id: true, productId: true },
      })
    : [];
  const productOf = new Map(variants.map((variant) => [variant.id, variant.productId]));
  const totals = new Map<string, number>();
  for (const row of sold) {
    const productId = productOf.get(row.variantId);
    if (productId) totals.set(productId, (totals.get(productId) ?? 0) + (row._sum.quantity ?? 0));
  }
  const items = [...totals]
    .map(([productId, unitsSold]) => ({ productId, unitsSold }))
    .filter((item) => item.unitsSold > 0)
    .sort((a, b) => b.unitsSold - a.unitsSold)
    .slice(0, limit);
  response.set("Cache-Control", "public, max-age=60");
  sendSuccess(response, items);
});
productRouter.get("/:id/variants", productController.getProductVariants);
productRouter.get("/:id/related", productController.getRelatedProducts);

productRouter.get("/:id/size-chart", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const product = await prisma.product.findFirst({ where: { id, status: "PUBLISHED" }, select: { id: true, categoryId: true } });
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  const chart = await prisma.sizeChart.findFirst({
    where: { OR: [{ productId: product.id }, { categoryId: product.categoryId }] },
    orderBy: { updatedAt: "desc" },
  });
  sendSuccess(response, chart);
});

productRouter.get("/:id/availability", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const variants = await prisma.productVariant.findMany({
    where: { productId: id, isActive: true, product: { status: "PUBLISHED" } },
    select: { id: true, sku: true, size: true, colour: true, inventory: { select: { stockOnHand: true, reserved: true } } },
  });
  sendSuccess(response, variants.map((variant) => ({
    ...variant,
    available: variant.inventory ? variant.inventory.stockOnHand - variant.inventory.reserved : 0,
  })));
});

productRouter.get("/:id/reviews", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const where = { productId: id, status: "APPROVED" };
  const [reviews, summary] = await Promise.all([
    prisma.review.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, rating: true, title: true, body: true, createdAt: true, user: { select: { name: true } } },
    }),
    prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
  ]);
  sendSuccess(response, {
    // Only a first name is shown publicly; never the email or user id.
    items: reviews.map(({ user, ...review }) => ({ ...review, author: user.name?.split(" ")[0] || "Customer" })),
    averageRating: summary._avg.rating ? Math.round(summary._avg.rating * 10) / 10 : null,
    count: summary._count._all,
  });
});

productRouter.post("/:id/reviews", requireAuth, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    rating: z.coerce.number().int().min(1).max(5),
    title: z.string().trim().max(200).optional(),
    body: z.string().trim().max(5000).optional(),
  }).parse(request.body);
  const product = await prisma.product.findFirst({ where: { id, status: "PUBLISHED" } });
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  // Verified buyers only: stops fake and competitor reviews.
  const purchased = await prisma.orderItem.count({
    where: { variant: { productId: id }, order: { userId: request.authUser!.id, status: "DELIVERED" } },
  });
  if (purchased === 0) {
    throw new HttpError(403, "PURCHASE_REQUIRED", "You can review a product after it has been delivered to you");
  }
  const review = await prisma.review.upsert({
    where: { productId_userId: { productId: id, userId: request.authUser!.id } },
    update: { ...input, status: "PENDING" },
    create: { productId: id, userId: request.authUser!.id, ...input },
  });
  sendSuccess(response, review, { status: 201, message: "Review submitted for approval" });
});

productRouter.get("/:slug", productController.getProduct);
