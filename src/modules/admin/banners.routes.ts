/** Storefront banners with scheduling. */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";
import { requireAdminManager } from "../../middleware/auth.js";
import { onlySent } from "./admin.shared.js";
import { safeHref } from "./content.routes.js";

export const adminBannersRouter = Router();

const bannerSchema = z.object({
  desktopImage: z.url(),
  mobileImage: z.url().nullable().optional(),
  title: z.string().trim().max(200).nullable().optional(),
  subtitle: z.string().trim().max(500).nullable().optional(),
  ctaLabel: z.string().trim().max(100).nullable().optional(),
  ctaLink: safeHref.nullable().optional(),
  placement: z.string().trim().min(1).max(100).default("homepage"),
  sortOrder: z.coerce.number().int().min(0).default(0),
  status: z.enum(["DRAFT", "PUBLISHED", "PAUSED"]).default("DRAFT"),
  startAt: z.coerce.date().nullable().optional(),
  endAt: z.coerce.date().nullable().optional(),
});

function assertBannerDateRange(startAt: Date | null | undefined, endAt: Date | null | undefined) {
  if (startAt && endAt && startAt > endAt) {
    throw new HttpError(400, "INVALID_BANNER_DATE_RANGE", "Banner start time must be before its end time");
  }
}

adminBannersRouter.get("/admin/banners", requireAdminManager, async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["DRAFT", "PUBLISHED", "PAUSED"]).optional(),
    placement: z.string().trim().max(100).optional(),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.placement ? { placement: query.placement } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.banner.findMany({
      where,
      orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
      skip: page.skip,
      take: page.take,
    }),
    prisma.banner.count({ where }),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminBannersRouter.post("/admin/banners", requireAdminManager, async (request, response) => {
  const input = bannerSchema.parse(request.body);
  assertBannerDateRange(input.startAt, input.endAt);
  const banner = await prisma.banner.create({ data: input });
  sendSuccess(response, banner, { status: 201, message: "Banner created successfully" });
});

adminBannersRouter.patch("/admin/banners/:id", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = onlySent(bannerSchema.partial().parse(request.body), request.body);
  if (Object.values(input).every((value) => value === undefined)) {
    throw new HttpError(400, "EMPTY_UPDATE", "At least one banner field must be provided");
  }
  const existing = await prisma.banner.findUnique({ where: { id } });
  if (!existing) throw new HttpError(404, "BANNER_NOT_FOUND", "Banner not found");
  assertBannerDateRange(
    input.startAt !== undefined ? input.startAt : existing.startAt,
    input.endAt !== undefined ? input.endAt : existing.endAt,
  );
  const banner = await prisma.banner.update({ where: { id }, data: input });
  sendSuccess(response, banner, { message: "Banner updated successfully" });
});

adminBannersRouter.delete("/admin/banners/:id", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const deleted = await prisma.banner.deleteMany({ where: { id } });
  if (deleted.count === 0) throw new HttpError(404, "BANNER_NOT_FOUND", "Banner not found");
  sendSuccess(response, { deleted: true }, { message: "Banner deleted successfully" });
});
