import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { requireAuth } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";

export const cartWishlistRouter = Router();

// Scope auth to this router's own paths so public routes registered later stay public.
cartWishlistRouter.use(["/cart", "/wishlist"], requireAuth);

const MAX_LINE_QUANTITY = 20;

function availableStock(inventory: { stockOnHand: number; reserved: number } | null) {
  return inventory ? Math.max(0, inventory.stockOnHand - inventory.reserved) : 0;
}

function unitPricePaise(variant: { sellingPaise: number | null; price: unknown }) {
  return variant.sellingPaise ?? Math.round(Number(variant.price) * 100);
}

function mrpPaise(variant: { mrpPaise: number | null; compareAtPrice: unknown }) {
  if (variant.mrpPaise) return variant.mrpPaise;
  return variant.compareAtPrice ? Math.round(Number(variant.compareAtPrice) * 100) : null;
}

/** Only shopper-safe variant fields: never unit cost or raw stock numbers. */
const variantSelect = {
  id: true, sku: true, size: true, colour: true, price: true, compareAtPrice: true,
  sellingPaise: true, mrpPaise: true, isActive: true,
  inventory: { select: { stockOnHand: true, reserved: true } },
  product: {
    select: {
      id: true, name: true, slug: true, status: true,
      images: { orderBy: { sortOrder: "asc" as const }, take: 1, select: { url: true, alt: true } },
    },
  },
} as const;

type SafeVariant = {
  id: string; sku: string; size: string | null; colour: string | null; price: unknown; compareAtPrice: unknown;
  sellingPaise: number | null; mrpPaise: number | null; isActive: boolean;
  inventory: { stockOnHand: number; reserved: number } | null;
  product: { id: string; name: string; slug: string; status: string; images: Array<{ url: string; alt: string | null }> };
};

function variantView(variant: SafeVariant) {
  const available = availableStock(variant.inventory);
  return {
    variantId: variant.id,
    sku: variant.sku,
    size: variant.size,
    colour: variant.colour,
    unitPricePaise: unitPricePaise(variant),
    mrpPaise: mrpPaise(variant),
    available: Math.min(available, MAX_LINE_QUANTITY),
    isAvailable: variant.isActive && variant.product.status === "PUBLISHED" && available > 0,
    product: {
      id: variant.product.id,
      name: variant.product.name,
      slug: variant.product.slug,
      image: variant.product.images[0] ?? null,
    },
  };
}

async function getOrCreateCart(userId: string) {
  return prisma.cart.upsert({
    where: { guestKey: `user:${userId}` },
    update: {},
    create: { guestKey: `user:${userId}`, userId },
    include: { items: { orderBy: { createdAt: "asc" }, include: { variant: { select: variantSelect } } } },
  });
}

/** The cart as the storefront shows it. Prices always come from the database. */
async function cartView(userId: string) {
  const cart = await getOrCreateCart(userId);
  const items = cart.items.map((line) => ({ id: line.id, quantity: line.quantity, ...variantView(line.variant) }));
  const buyable = items.filter((item) => item.isAvailable);
  return {
    items,
    itemCount: buyable.reduce((sum, item) => sum + item.quantity, 0),
    subtotalPaise: buyable.reduce((sum, item) => sum + item.unitPricePaise * item.quantity, 0),
  };
}

cartWishlistRouter.get("/cart", async (request, response) => {
  sendSuccess(response, await cartView(request.authUser!.id));
});

cartWishlistRouter.post("/cart/items", async (request, response) => {
  const input = z.object({
    variantId: z.uuid(),
    quantity: z.coerce.number().int().min(1).max(MAX_LINE_QUANTITY),
  }).parse(request.body);
  const variant = await prisma.productVariant.findFirst({
    where: { id: input.variantId, isActive: true, product: { status: "PUBLISHED" } },
    select: { inventory: { select: { stockOnHand: true, reserved: true } } },
  });
  if (!variant) throw new HttpError(404, "VARIANT_NOT_FOUND", "This item is no longer available");
  const cart = await getOrCreateCart(request.authUser!.id);
  const inCart = cart.items.find((line) => line.variantId === input.variantId)?.quantity ?? 0;
  const nextQuantity = inCart + input.quantity;
  if (nextQuantity > MAX_LINE_QUANTITY) {
    throw new HttpError(409, "QUANTITY_LIMIT", `You can buy at most ${MAX_LINE_QUANTITY} of one item`);
  }
  if (availableStock(variant.inventory) < nextQuantity) {
    throw new HttpError(409, "INSUFFICIENT_STOCK", "Requested quantity is not available");
  }
  await prisma.cartItem.upsert({
    where: { cartId_variantId: { cartId: cart.id, variantId: input.variantId } },
    update: { quantity: nextQuantity },
    create: { cartId: cart.id, variantId: input.variantId, quantity: input.quantity },
  });
  sendSuccess(response, await cartView(request.authUser!.id), { status: 201, message: "Added to bag" });
});

cartWishlistRouter.patch("/cart/items/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const { quantity } = z.object({ quantity: z.coerce.number().int().min(1).max(MAX_LINE_QUANTITY) }).parse(request.body);
  const cart = await getOrCreateCart(request.authUser!.id);
  const item = cart.items.find((line) => line.id === id);
  if (!item) throw new HttpError(404, "CART_ITEM_NOT_FOUND", "Cart item not found");
  if (availableStock(item.variant.inventory) < quantity) {
    throw new HttpError(409, "INSUFFICIENT_STOCK", "Requested quantity is not available");
  }
  await prisma.cartItem.update({ where: { id }, data: { quantity } });
  sendSuccess(response, await cartView(request.authUser!.id));
});

cartWishlistRouter.delete("/cart/items/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const cart = await getOrCreateCart(request.authUser!.id);
  const deleted = await prisma.cartItem.deleteMany({ where: { id, cartId: cart.id } });
  if (deleted.count === 0) throw new HttpError(404, "CART_ITEM_NOT_FOUND", "Cart item not found");
  sendSuccess(response, await cartView(request.authUser!.id));
});

cartWishlistRouter.delete("/cart", async (request, response) => {
  const cart = await getOrCreateCart(request.authUser!.id);
  await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
  sendSuccess(response, await cartView(request.authUser!.id));
});

/** Moves a guest bag (kept in the browser) into the account after sign-in. */
cartWishlistRouter.post("/cart/merge", async (request, response) => {
  const { items } = z.object({
    items: z.array(z.object({ variantId: z.uuid(), quantity: z.coerce.number().int().min(1).max(MAX_LINE_QUANTITY) })).max(100),
  }).parse(request.body);
  const cart = await getOrCreateCart(request.authUser!.id);
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: items.map((item) => item.variantId) }, isActive: true, product: { status: "PUBLISHED" } },
    select: { id: true, inventory: { select: { stockOnHand: true, reserved: true } } },
  });
  const variantsById = new Map(variants.map((variant) => [variant.id, variant]));
  for (const input of items) {
    const variant = variantsById.get(input.variantId);
    if (!variant) continue; // drop items that are no longer on sale
    const inCart = cart.items.find((line) => line.variantId === input.variantId)?.quantity ?? 0;
    const quantity = Math.min(inCart + input.quantity, MAX_LINE_QUANTITY, availableStock(variant.inventory));
    if (quantity < 1) continue;
    await prisma.cartItem.upsert({
      where: { cartId_variantId: { cartId: cart.id, variantId: input.variantId } },
      update: { quantity },
      create: { cartId: cart.id, variantId: input.variantId, quantity },
    });
  }
  sendSuccess(response, await cartView(request.authUser!.id), { message: "Bag updated" });
});

async function wishlistView(userId: string) {
  const items = await prisma.wishlistItem.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, variant: { select: variantSelect } },
  });
  return items.map((item) => ({ id: item.id, createdAt: item.createdAt, ...variantView(item.variant) }));
}

cartWishlistRouter.get("/wishlist", async (request, response) => {
  sendSuccess(response, await wishlistView(request.authUser!.id));
});

cartWishlistRouter.post("/wishlist/items", async (request, response) => {
  const { variantId } = z.object({ variantId: z.uuid() }).parse(request.body);
  const userId = request.authUser!.id;
  const variant = await prisma.productVariant.findFirst({
    where: { id: variantId, isActive: true, product: { status: "PUBLISHED" } },
    select: { id: true },
  });
  if (!variant) throw new HttpError(404, "VARIANT_NOT_FOUND", "This item is no longer available");
  if (await prisma.wishlistItem.count({ where: { userId } }) >= 200) {
    throw new HttpError(409, "WISHLIST_FULL", "Your wishlist is full");
  }
  await prisma.wishlistItem.upsert({
    where: { userId_variantId: { userId, variantId } },
    update: {},
    create: { userId, variantId },
  });
  sendSuccess(response, await wishlistView(userId), { status: 201, message: "Saved to wishlist" });
});

cartWishlistRouter.delete("/wishlist/items/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const userId = request.authUser!.id;
  const deleted = await prisma.wishlistItem.deleteMany({ where: { id, userId } });
  if (deleted.count === 0) throw new HttpError(404, "WISHLIST_ITEM_NOT_FOUND", "Wishlist item not found");
  sendSuccess(response, await wishlistView(userId));
});
