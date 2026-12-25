/** Stock levels, manual adjustments, movement history and low-stock alerts. */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";

export const adminInventoryRouter = Router();

adminInventoryRouter.get("/admin/inventory/", async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const [items, total] = await Promise.all([
    prisma.inventory.findMany({
      include: { variant: { include: { product: { select: { id: true, name: true, slug: true } } } } },
      orderBy: { updatedAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.inventory.count(),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminInventoryRouter.post("/admin/inventory/adjust", async (request, response) => {
  const input = z.object({
    variantId: z.uuid(),
    quantityDelta: z.coerce.number().int(),
    reason: z.string().trim().min(1).max(500),
  }).parse(request.body);
  const result = await prisma.$transaction(async (transaction) => {
    const inventory = await transaction.inventory.findUnique({ where: { variantId: input.variantId } });
    if (!inventory) throw new HttpError(404, "INVENTORY_NOT_FOUND", "Inventory not found");
    const nextStock = inventory.stockOnHand + input.quantityDelta;
    if (nextStock < 0) throw new HttpError(409, "NEGATIVE_STOCK", "Stock cannot become negative");
    if (nextStock < inventory.reserved) {
      throw new HttpError(409, "STOCK_BELOW_RESERVED", `${inventory.reserved} units are held for unpaid orders; stock cannot go below that`);
    }
    const updated = await transaction.inventory.update({
      where: { variantId: input.variantId },
      data: { stockOnHand: nextStock },
    });
    await transaction.inventoryMovement.create({
      data: {
        variantId: input.variantId,
        quantity: input.quantityDelta,
        reason: input.reason,
        actorId: request.authUser!.id,
      },
    });
    return updated;
  });
  sendSuccess(response, result, { message: "Inventory adjusted" });
});

adminInventoryRouter.get("/admin/inventory/history", async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(request.query);
  const page = pagination(query.page, query.limit);
  const [items, total] = await Promise.all([
    prisma.inventoryMovement.findMany({
      include: { variant: { include: { product: true } } },
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.inventoryMovement.count(),
  ]);
  sendSuccess(response, items, { meta: { ...page.meta, total } });
});

adminInventoryRouter.get("/admin/inventory/low-stock", async (_request, response) => {
  const items = await prisma.inventory.findMany({
    include: { variant: { include: { product: true } } },
  });
  sendSuccess(response, items.filter((item) => item.stockOnHand - item.reserved <= item.lowStockThreshold));
});
