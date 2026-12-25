/** Categories, products, product variants (size/colour/price/stock) and product images. */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";
import { onlySent } from "./admin.shared.js";

export const adminCatalogRouter = Router();

adminCatalogRouter.get("/admin/categories", async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["active", "inactive"]).optional(),
    search: z.string().trim().max(100).optional(),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = {
    ...(query.status ? { isActive: query.status === "active" } : {}),
    ...(query.search ? { OR: [
      { name: { contains: query.search, mode: "insensitive" as const } },
      { slug: { contains: query.search, mode: "insensitive" as const } },
    ] } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.category.findMany({ where, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], skip: page.skip, take: page.take }),
    prisma.category.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

const categorySchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: z.string().trim().min(1).max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().trim().max(5000).nullable().optional(),
  imageUrl: z.url({ protocol: /^https?$/ }).max(2048).nullable().optional(),
  parentId: z.uuid().nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).default(0),
  isActive: z.boolean().default(true),
});

adminCatalogRouter.post("/admin/categories", async (request, response) => {
  const input = categorySchema.parse(request.body);
  const category = await prisma.category.create({ data: input });
  sendSuccess(response, category, { status: 201, message: "Category created successfully" });
});

adminCatalogRouter.get("/admin/categories/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const category = await prisma.category.findUnique({ where: { id } });
  if (!category) throw new HttpError(404, "CATEGORY_NOT_FOUND", "Category not found");
  sendSuccess(response, category);
});

adminCatalogRouter.patch("/admin/categories/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = onlySent(categorySchema.partial().parse(request.body), request.body);
  if (input.parentId === id) throw new HttpError(422, "INVALID_PARENT", "A category cannot be its own parent");
  const category = await prisma.category.update({ where: { id }, data: input }).catch((error) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2025") {
      throw new HttpError(404, "CATEGORY_NOT_FOUND", "Category not found");
    }
    throw error;
  });
  sendSuccess(response, category, { message: "Category updated successfully" });
});

adminCatalogRouter.delete("/admin/categories/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const deleted = await prisma.category.deleteMany({ where: { id } });
  if (deleted.count === 0) throw new HttpError(404, "CATEGORY_NOT_FOUND", "Category not found");
  sendSuccess(response, { deleted: true }, { message: "Category deleted successfully" });
});

adminCatalogRouter.get("/admin/products", async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: z.string().trim().max(100).optional(),
    status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.search ? { OR: [{ name: { contains: query.search, mode: "insensitive" as const } }, { designNo: { contains: query.search, mode: "insensitive" as const } }] } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      include: { category: true, images: { orderBy: { sortOrder: "asc" }, take: 1 }, variants: { include: { inventory: true }, orderBy: { createdAt: "asc" } } },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.product.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

const productSchema = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z.string().trim().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().trim().max(10000).nullable().optional(),
  designNo: z.string().trim().max(100).nullable().optional(),
  // HSN code for the GST invoice: 4, 6 or 8 digits (e.g. 5407 silk sarees, 6204 ladies dresses).
  hsn: z.union([z.literal("").transform(() => null), z.string().trim().regex(/^\d{4}(\d{2}){0,2}$/, "HSN code must be 4, 6 or 8 digits")]).nullable().optional(),
  fabric: z.string().trim().max(200).nullable().optional(),
  design: z.string().trim().max(200).nullable().optional(),
  work: z.string().trim().max(200).nullable().optional(),
  pattern: z.string().trim().max(200).nullable().optional(),
  fit: z.string().trim().max(100).nullable().optional(),
  neck: z.string().trim().max(100).nullable().optional(),
  sleeve: z.string().trim().max(100).nullable().optional(),
  occasion: z.string().trim().max(200).nullable().optional(),
  care: z.string().trim().max(1000).nullable().optional(),
  badge: z.string().trim().max(40).nullable().optional(),
  categoryId: z.uuid().nullable().optional(),
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).default("DRAFT"),
});

adminCatalogRouter.post("/admin/products", async (request, response) => {
  const product = await prisma.product.create({ data: productSchema.parse(request.body) });
  sendSuccess(response, product, { status: 201, message: "Product created successfully" });
});

adminCatalogRouter.get("/admin/products/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const product = await prisma.product.findUnique({
    where: { id },
    include: { category: true, images: { orderBy: { sortOrder: "asc" } }, variants: { include: { inventory: true } } },
  });
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  sendSuccess(response, product);
});

adminCatalogRouter.patch("/admin/products/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = onlySent(productSchema.partial().parse(request.body), request.body);
  const product = await prisma.product.update({ where: { id }, data: input });
  sendSuccess(response, product, { message: "Product updated successfully" });
});

adminCatalogRouter.delete("/admin/products/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const deleted = await prisma.product.deleteMany({ where: { id } });
  if (deleted.count === 0) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  sendSuccess(response, { deleted: true }, { message: "Product deleted successfully" });
});

adminCatalogRouter.post("/admin/products/:id/publish", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  // A live product needs a photo. Without an active size it shows as "Price on request"
  // (visible, but it can't be added to the bag until a size with a price is added).
  const [photos, sellable] = await Promise.all([
    prisma.productImage.count({ where: { productId: id } }),
    prisma.productVariant.count({ where: { productId: id, isActive: true } }),
  ]);
  if (photos === 0) {
    throw new HttpError(422, "PRODUCT_NOT_READY", "Add at least one photo before making this product live");
  }
  sendSuccess(response, await prisma.product.update({ where: { id }, data: { status: "PUBLISHED" } }), {
    message: sellable ? "Product is now live in the store" : "Product is live as “Price on request”. Add a size with a price so customers can buy it.",
  });
});

adminCatalogRouter.post("/admin/products/:id/unpublish", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  sendSuccess(response, await prisma.product.update({ where: { id }, data: { status: "DRAFT" } }), { message: "Product hidden from the store (moved to drafts)" });
});

adminCatalogRouter.post("/admin/products/:id/duplicate", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const source = await prisma.product.findUnique({ where: { id }, include: { variants: true, images: true } });
  if (!source) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  const duplicate = await prisma.product.create({
    data: {
      name: `${source.name} Copy`,
      slug: `${source.slug}-copy-${Date.now()}`,
      description: source.description,
      designNo: source.designNo,
      hsn: source.hsn,
      fabric: source.fabric,
      design: source.design,
      categoryId: source.categoryId,
      status: "DRAFT",
      variants: {
        create: source.variants.map((variant) => ({
          sku: `${variant.sku}-COPY-${Date.now()}`,
          size: variant.size,
          colour: variant.colour,
          price: variant.price,
          compareAtPrice: variant.compareAtPrice,
          unitCost: variant.unitCost,
          mrpPaise: variant.mrpPaise,
          sellingPaise: variant.sellingPaise,
          isActive: false,
        })),
      },
      images: {
        create: source.images.map((image) => ({ url: image.url, alt: image.alt, sortOrder: image.sortOrder })),
      },
    },
  });
  sendSuccess(response, duplicate, { status: 201, message: "Product duplicated" });
});

// ---------- Variants (size / colour / price / stock) ----------

const rupees = z.coerce.number().min(0).max(10_000_000).multipleOf(0.01);
const variantSchema = z.object({
  sku: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9._-]+$/, "Use letters, numbers, dot, dash or underscore"),
  size: z.string().trim().max(40).nullable().optional(),
  colour: z.string().trim().max(60).nullable().optional(),
  price: rupees.refine((value) => value > 0, "Price must be greater than 0"),
  compareAtPrice: rupees.nullable().optional(),
  unitCost: rupees.nullable().optional(),
  weightGrams: z.coerce.number().int().min(0).max(100_000).optional(),
  isActive: z.boolean().optional(),
});

function toPaise(value: number) {
  return Math.round(value * 100);
}

/** Keep the rupee columns and the paise columns checkout uses in step. */
function variantPriceData(input: { price?: number; compareAtPrice?: number | null }) {
  return {
    ...(input.price !== undefined ? { sellingPaise: toPaise(input.price) } : {}),
    ...(input.compareAtPrice !== undefined
      ? { mrpPaise: input.compareAtPrice === null ? null : toPaise(input.compareAtPrice) }
      : {}),
  };
}

function assertMrp(price: number | undefined, compareAtPrice: number | null | undefined) {
  if (price !== undefined && compareAtPrice != null && compareAtPrice < price) {
    throw new HttpError(422, "INVALID_MRP", "MRP (compare-at price) cannot be lower than the selling price");
  }
}

adminCatalogRouter.post("/admin/products/:id/variants", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = variantSchema.extend({
    stock: z.coerce.number().int().min(0).max(1_000_000).default(0),
    lowStockThreshold: z.coerce.number().int().min(0).max(10_000).default(5),
  }).parse(request.body);
  assertMrp(input.price, input.compareAtPrice);
  const product = await prisma.product.findUnique({ where: { id }, select: { id: true } });
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  const { stock, lowStockThreshold, ...fields } = input;
  const variant = await prisma.$transaction(async (tx) => {
    const created = await tx.productVariant.create({
      data: {
        ...fields,
        sku: fields.sku.toUpperCase(),
        productId: id,
        ...variantPriceData(fields),
        inventory: { create: { stockOnHand: stock, lowStockThreshold } },
      },
      include: { inventory: true },
    });
    if (stock > 0) {
      await tx.inventoryMovement.create({
        data: { variantId: created.id, quantity: stock, reason: "Opening stock", actorId: request.authUser!.id },
      });
    }
    return created;
  });
  sendSuccess(response, variant, { status: 201, message: "Variant created" });
});

adminCatalogRouter.patch("/admin/variants/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = variantSchema.partial().extend({
    lowStockThreshold: z.coerce.number().int().min(0).max(10_000).optional(),
  }).parse(request.body);
  const existing = await prisma.productVariant.findUnique({ where: { id } });
  if (!existing) throw new HttpError(404, "VARIANT_NOT_FOUND", "Variant not found");
  assertMrp(
    input.price ?? Number(existing.price),
    input.compareAtPrice !== undefined ? input.compareAtPrice : existing.compareAtPrice === null ? null : Number(existing.compareAtPrice),
  );
  const { lowStockThreshold, ...fields } = input;
  const variant = await prisma.productVariant.update({
    where: { id },
    data: {
      ...fields,
      ...(fields.sku ? { sku: fields.sku.toUpperCase() } : {}),
      ...variantPriceData(fields),
      ...(lowStockThreshold !== undefined
        ? { inventory: { upsert: { create: { lowStockThreshold }, update: { lowStockThreshold } } } }
        : {}),
    },
    include: { inventory: true },
  });
  sendSuccess(response, variant, { message: "Variant updated" });
});

adminCatalogRouter.delete("/admin/variants/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const variant = await prisma.productVariant.findUnique({
    where: { id },
    include: { _count: { select: { orderItems: true } } },
  });
  if (!variant) throw new HttpError(404, "VARIANT_NOT_FOUND", "Variant not found");
  // Variants that were ever ordered must stay for order history; hide them instead.
  if (variant._count.orderItems > 0) {
    await prisma.productVariant.update({ where: { id }, data: { isActive: false } });
    await prisma.cartItem.deleteMany({ where: { variantId: id } });
    sendSuccess(response, { deleted: false, deactivated: true }, { message: "Variant has orders, so it was hidden instead of deleted" });
    return;
  }
  await prisma.productVariant.delete({ where: { id } });
  sendSuccess(response, { deleted: true }, { message: "Variant deleted" });
});


const httpsUrl = z.url({ protocol: /^https$/ }).max(2048);

adminCatalogRouter.post("/admin/products/:id/images", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    url: httpsUrl,
    alt: z.string().trim().max(200).optional(),
    sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
  }).parse(request.body);
  const product = await prisma.product.findUnique({
    where: { id },
    select: { name: true, _count: { select: { images: true } } },
  });
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  if (product._count.images >= 15) throw new HttpError(409, "IMAGE_LIMIT", "A product can have at most 15 images");
  const image = await prisma.productImage.create({
    data: {
      productId: id,
      url: input.url,
      alt: input.alt ?? product.name,
      sortOrder: input.sortOrder ?? product._count.images,
    },
  });
  sendSuccess(response, image, { status: 201, message: "Image added" });
});

adminCatalogRouter.patch("/admin/images/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    alt: z.string().trim().max(200).optional(),
    sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
  }).parse(request.body);
  sendSuccess(response, await prisma.productImage.update({ where: { id }, data: input }), { message: "Image updated" });
});

adminCatalogRouter.delete("/admin/images/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const deleted = await prisma.productImage.deleteMany({ where: { id } });
  if (deleted.count === 0) throw new HttpError(404, "IMAGE_NOT_FOUND", "Image not found");
  sendSuccess(response, { deleted: true }, { message: "Image removed" });
});
