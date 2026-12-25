import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { requireAdminManager } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { onlySent } from "./admin.shared.js";

/**
 * Everything the storefront shows outside the catalogue: homepage layout, menus, footer,
 * information pages and curated collections. Mounted inside adminRouter (already authenticated).
 */
export const adminCmsRouter = Router();
adminCmsRouter.use(
  ["/admin/homepage-sections", "/admin/navigation", "/admin/footer-sections", "/admin/pages", "/admin/collections"],
  requireAdminManager,
);

const idParam = z.object({ id: z.uuid() });
const slug = z.string().trim().min(1).max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers and dashes");

/** A link the storefront may render: a site path ("/sale") or an http(s) URL. Blocks javascript: etc. */
export const safeHref = z.string().trim().min(1).max(2048).refine(
  (value) => /^\/(?!\/)/.test(value) || /^https?:\/\//i.test(value) || /^(mailto|tel):/i.test(value),
  "Use a path starting with / or a full https:// link",
);
const imageUrl = z.url({ protocol: /^https?$/ }).max(2048);
const optionalImage = z.union([z.literal(""), imageUrl]).optional();


function notFound(what: string) {
  return (error: unknown) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2025") {
      throw new HttpError(404, "NOT_FOUND", `${what} not found`);
    }
    throw error;
  };
}

// ---------- Homepage sections ----------
// Each section is a typed block the storefront knows how to draw, in admin-chosen order.

export const homepageContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bannerSlider"), placement: z.string().trim().min(1).max(100).default("homepage") }),
  z.object({ type: z.literal("categoryGrid"), limit: z.coerce.number().int().min(1).max(24).default(8) }),
  z.object({
    type: z.literal("productGrid"),
    source: z.enum(["newest", "category", "collection"]).default("newest"),
    sourceSlug: z.string().trim().max(160).optional(),
    limit: z.coerce.number().int().min(1).max(24).default(8),
  }),
  z.object({
    type: z.literal("imageText"),
    imageUrl,
    body: z.string().trim().max(2000).default(""),
    ctaLabel: z.string().trim().max(60).optional(),
    ctaLink: safeHref.optional(),
  }),
  z.object({ type: z.literal("text"), body: z.string().trim().min(1).max(5000) }),
]);

const sectionSchema = z.object({
  key: z.string().trim().min(1).max(80).regex(/^[a-z0-9_-]+$/),
  title: z.string().trim().max(200).nullable().optional(),
  subtitle: z.string().trim().max(500).nullable().optional(),
  content: homepageContentSchema,
  isEnabled: z.boolean().default(true),
  sortOrder: z.coerce.number().int().min(0).max(1000).default(0),
});

adminCmsRouter.get("/admin/homepage-sections", async (_request, response) => {
  sendSuccess(response, await prisma.homepageSection.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }));
});
adminCmsRouter.post("/admin/homepage-sections", async (request, response) => {
  const input = sectionSchema.parse(request.body);
  sendSuccess(response, await prisma.homepageSection.create({ data: input }), { status: 201, message: "Section created" });
});
adminCmsRouter.patch("/admin/homepage-sections/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  const input = onlySent(sectionSchema.partial().parse(request.body), request.body);
  sendSuccess(response, await prisma.homepageSection.update({ where: { id }, data: input }).catch(notFound("Section")), { message: "Section updated" });
});
adminCmsRouter.delete("/admin/homepage-sections/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  await prisma.homepageSection.delete({ where: { id } }).catch(notFound("Section"));
  sendSuccess(response, { deleted: true }, { message: "Section deleted" });
});

// ---------- Navigation ----------

const navSchema = z.object({
  label: z.string().trim().min(1).max(60),
  href: safeHref,
  parentId: z.uuid().nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(1000).default(0),
  isActive: z.boolean().default(true),
});

adminCmsRouter.get("/admin/navigation", async (_request, response) => {
  sendSuccess(response, await prisma.navigationItem.findMany({ orderBy: [{ parentId: "asc" }, { sortOrder: "asc" }] }));
});
adminCmsRouter.post("/admin/navigation", async (request, response) => {
  const input = navSchema.parse(request.body);
  if (input.parentId) {
    const parent = await prisma.navigationItem.findUnique({ where: { id: input.parentId } });
    if (!parent || parent.parentId) throw new HttpError(422, "INVALID_PARENT", "Menus can be at most two levels deep");
  }
  sendSuccess(response, await prisma.navigationItem.create({ data: input }), { status: 201, message: "Menu item created" });
});
adminCmsRouter.patch("/admin/navigation/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  const input = onlySent(navSchema.partial().parse(request.body), request.body);
  if (input.parentId === id) throw new HttpError(422, "INVALID_PARENT", "An item cannot be its own parent");
  sendSuccess(response, await prisma.navigationItem.update({ where: { id }, data: input }).catch(notFound("Menu item")), { message: "Menu item updated" });
});
adminCmsRouter.delete("/admin/navigation/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  await prisma.navigationItem.delete({ where: { id } }).catch(notFound("Menu item"));
  sendSuccess(response, { deleted: true }, { message: "Menu item deleted" });
});

// ---------- Footer ----------

const footerSchema = z.object({
  title: z.string().trim().min(1).max(80),
  content: z.object({
    text: z.string().trim().max(1000).optional(),
    links: z.array(z.object({ label: z.string().trim().min(1).max(60), href: safeHref })).max(20).default([]),
  }),
  sortOrder: z.coerce.number().int().min(0).max(1000).default(0),
  isActive: z.boolean().default(true),
});

adminCmsRouter.get("/admin/footer-sections", async (_request, response) => {
  sendSuccess(response, await prisma.footerSection.findMany({ orderBy: { sortOrder: "asc" } }));
});
adminCmsRouter.post("/admin/footer-sections", async (request, response) => {
  sendSuccess(response, await prisma.footerSection.create({ data: footerSchema.parse(request.body) }), { status: 201, message: "Footer section created" });
});
adminCmsRouter.patch("/admin/footer-sections/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  const input = onlySent(footerSchema.partial().parse(request.body), request.body);
  sendSuccess(response, await prisma.footerSection.update({ where: { id }, data: input }).catch(notFound("Footer section")), { message: "Footer section updated" });
});
adminCmsRouter.delete("/admin/footer-sections/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  await prisma.footerSection.delete({ where: { id } }).catch(notFound("Footer section"));
  sendSuccess(response, { deleted: true }, { message: "Footer section deleted" });
});

// ---------- Information pages (About, Shipping, Returns, Privacy, Terms...) ----------
// Body is plain text (blank line = new paragraph); the storefront never renders it as HTML.

const pageSchema = z.object({
  title: z.string().trim().min(1).max(160),
  slug,
  content: z.object({ body: z.string().max(50_000) }),
  status: z.enum(["DRAFT", "PUBLISHED"]).default("DRAFT"),
});

adminCmsRouter.get("/admin/pages", async (_request, response) => {
  sendSuccess(response, await prisma.page.findMany({ orderBy: { title: "asc" } }));
});
adminCmsRouter.post("/admin/pages", async (request, response) => {
  const input = pageSchema.parse(request.body);
  const page = await prisma.page.create({
    data: { ...input, publishedAt: input.status === "PUBLISHED" ? new Date() : null },
  });
  sendSuccess(response, page, { status: 201, message: "Page created" });
});
adminCmsRouter.patch("/admin/pages/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  const input = onlySent(pageSchema.partial().parse(request.body), request.body);
  const existing = await prisma.page.findUnique({ where: { id } });
  if (!existing) throw new HttpError(404, "NOT_FOUND", "Page not found");
  const publishedAt = input.status === "PUBLISHED" && existing.status !== "PUBLISHED" ? new Date() : undefined;
  sendSuccess(response, await prisma.page.update({ where: { id }, data: { ...input, ...(publishedAt ? { publishedAt } : {}) } }), { message: "Page updated" });
});
adminCmsRouter.delete("/admin/pages/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  await prisma.page.delete({ where: { id } }).catch(notFound("Page"));
  sendSuccess(response, { deleted: true }, { message: "Page deleted" });
});

// ---------- Collections (curated product groups, e.g. "Wedding Edit") ----------

const collectionSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug,
  description: z.string().trim().max(5000).nullable().optional(),
  imageUrl: optionalImage,
  isActive: z.boolean().default(true),
  sortOrder: z.coerce.number().int().min(0).max(1000).default(0),
});

adminCmsRouter.get("/admin/collections", async (_request, response) => {
  sendSuccess(response, await prisma.collection.findMany({
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    include: { products: { orderBy: { sortOrder: "asc" }, include: { product: { select: { id: true, name: true, slug: true, status: true } } } } },
  }));
});
adminCmsRouter.post("/admin/collections", async (request, response) => {
  const input = collectionSchema.parse(request.body);
  sendSuccess(response, await prisma.collection.create({ data: { ...input, imageUrl: input.imageUrl || null } }), { status: 201, message: "Collection created" });
});
adminCmsRouter.patch("/admin/collections/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  const input = onlySent(collectionSchema.partial().parse(request.body), request.body);
  const data = { ...input, ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl || null } : {}) };
  sendSuccess(response, await prisma.collection.update({ where: { id }, data }).catch(notFound("Collection")), { message: "Collection updated" });
});
adminCmsRouter.delete("/admin/collections/:id", async (request, response) => {
  const { id } = idParam.parse(request.params);
  await prisma.collection.delete({ where: { id } }).catch(notFound("Collection"));
  sendSuccess(response, { deleted: true }, { message: "Collection deleted" });
});
/** Replace the collection's product list (in the given order). */
adminCmsRouter.put("/admin/collections/:id/products", async (request, response) => {
  const { id } = idParam.parse(request.params);
  const { productIds } = z.object({ productIds: z.array(z.uuid()).max(200) }).parse(request.body);
  const unique = [...new Set(productIds)];
  const found = await prisma.product.count({ where: { id: { in: unique } } });
  if (found !== unique.length) throw new HttpError(422, "INVALID_PRODUCT", "One or more products do not exist");
  await prisma.$transaction([
    prisma.collectionProduct.deleteMany({ where: { collectionId: id } }),
    prisma.collectionProduct.createMany({ data: unique.map((productId, sortOrder) => ({ collectionId: id, productId, sortOrder })) }),
  ]);
  sendSuccess(response, { collectionId: id, productIds: unique }, { message: "Collection products saved" });
});
