import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { getStoreSettings, isPublicSettingKey } from "../settings/store-settings.js";
import { env } from "../../config/env.js";

export const cmsRouter = Router();

cmsRouter.get("/home", async (_request, response) => {
  const [sections, banners] = await Promise.all([
    prisma.homepageSection.findMany({
      where: { isEnabled: true },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.banner.findMany({
      where: {
        status: "PUBLISHED",
        placement: "homepage",
        OR: [{ startAt: null }, { startAt: { lte: new Date() } }],
        AND: { OR: [{ endAt: null }, { endAt: { gte: new Date() } }] },
      },
      orderBy: { sortOrder: "asc" },
    }),
  ]);
  sendSuccess(response, { sections, banners });
});

cmsRouter.get("/banners", async (request, response) => {
  const placement = z.string().trim().max(100).optional().parse(request.query.placement);
  const now = new Date();
  const banners = await prisma.banner.findMany({
    where: {
      status: "PUBLISHED",
      ...(placement ? { placement } : {}),
      OR: [{ startAt: null }, { startAt: { lte: now } }],
      AND: { OR: [{ endAt: null }, { endAt: { gte: now } }] },
    },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
  });
  sendSuccess(response, banners);
});

/** Approved reviews with written feedback from across the store, for the homepage. First names only. */
cmsRouter.get("/reviews", async (request, response) => {
  const limit = z.coerce.number().int().min(1).max(24).default(9).parse(request.query.limit);
  const reviews = await prisma.review.findMany({
    where: { status: "APPROVED", body: { not: null }, product: { status: "PUBLISHED" } },
    orderBy: [{ rating: "desc" }, { createdAt: "desc" }],
    take: limit,
    select: {
      id: true, rating: true, title: true, body: true, createdAt: true,
      user: { select: { name: true } },
      product: {
        select: {
          name: true, slug: true,
          category: { select: { slug: true } },
          images: { orderBy: { sortOrder: "asc" }, take: 1, select: { url: true, alt: true } },
        },
      },
    },
  });
  sendSuccess(response, reviews.map(({ user, product, ...review }) => ({
    ...review,
    author: user.name?.split(" ")[0] || "Customer",
    product: { name: product.name, slug: product.slug, categorySlug: product.category?.slug ?? null, image: product.images[0] ?? null },
  })));
});

cmsRouter.get("/navigation", async (_request, response) => {
  const items = await prisma.navigationItem.findMany({
    where: { isActive: true, parentId: null },
    orderBy: { sortOrder: "asc" },
    include: {
      children: {
        where: { isActive: true },
        orderBy: { sortOrder: "asc" },
      },
    },
  });
  sendSuccess(response, items);
});

cmsRouter.get("/footer", async (_request, response) => {
  const sections = await prisma.footerSection.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: "asc" },
  });
  sendSuccess(response, sections);
});

cmsRouter.get("/pages/:slug", async (request, response) => {
  const { slug } = z.object({ slug: z.string().trim().min(1).max(160) }).parse(request.params);
  const page = await prisma.page.findFirst({
    where: { slug, status: "PUBLISHED" },
  });
  if (!page) throw new HttpError(404, "PAGE_NOT_FOUND", "Page not found");
  sendSuccess(response, page);
});

cmsRouter.get("/settings/public", async (_request, response) => {
  // Store info and checkout rules (with defaults) plus any extra settings marked public.
  const [store, extra] = await Promise.all([
    getStoreSettings(),
    prisma.setting.findMany({ where: { isPublic: true } }),
  ]);
  const publicStore = Object.fromEntries(Object.entries(store).filter(([key]) => isPublicSettingKey(key)));
  response.set("Cache-Control", "public, max-age=30");
  sendSuccess(response, {
    ...Object.fromEntries(extra.map((setting) => [setting.key, setting.value])),
    ...publicStore,
    // Whether online payment can actually be taken (keys configured). Never exposes the keys themselves.
    "checkout.razorpayReady": Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET),
  });
});

cmsRouter.post("/contact", async (request, response) => {
  const input = z.object({
    name: z.string().trim().min(1).max(120),
    email: z.email().optional(),
    phone: z.string().trim().min(8).max(20).optional(),
    subject: z.string().trim().max(200).optional(),
    message: z.string().trim().min(1).max(5000),
  }).parse(request.body);
  const enquiry = await prisma.contactEnquiry.create({ data: input });
  sendSuccess(response, { id: enquiry.id }, {
    status: 201,
    message: "Enquiry submitted successfully",
  });
});
