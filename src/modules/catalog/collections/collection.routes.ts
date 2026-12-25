import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../../config/database.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { HttpError } from "../../../utils/http-error.js";
import { pagination } from "../pagination.js";
import { exposeAvailability, productSummary } from "../products/product.repository.js";

export const collectionRouter = Router();

collectionRouter.get("/", async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = { isActive: true };
  const [items, total] = await Promise.all([
    prisma.collection.findMany({
      where,
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      skip: page.skip,
      take: page.take,
    }),
    prisma.collection.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

collectionRouter.get("/:slug", async (request, response) => {
  const { slug } = z.object({ slug: z.string().trim().min(1).max(160) }).parse(request.params);
  const collection = await prisma.collection.findFirst({
    where: { slug, isActive: true },
    include: {
      products: {
        // Only published products, and never internal fields such as cost price.
        where: { product: { status: "PUBLISHED" } },
        orderBy: { sortOrder: "asc" },
        include: { product: { select: productSummary } },
      },
    },
  });
  if (!collection) throw new HttpError(404, "COLLECTION_NOT_FOUND", "Collection not found");
  sendSuccess(response, {
    ...collection,
    products: collection.products.map(({ product }) => exposeAvailability(product)),
  });
});
