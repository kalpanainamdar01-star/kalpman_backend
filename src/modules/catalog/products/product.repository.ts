import type { Prisma } from "../../../../generated/prisma/client.js";
import { prisma } from "../../../config/database.js";
import { pagination } from "../pagination.js";

type ProductFilters = {
  page: number;
  limit: number;
  search?: string;
  categoryId?: string;
  /** Category slug; also matches products in its sub-categories. */
  category?: string;
  size?: string;
  colour?: string;
  minPrice?: number;
  maxPrice?: number;
  sortBy: "createdAt" | "name" | "price";
  sortOrder: "asc" | "desc";
};

/**
 * Size, colour and price filters match on a product's active sizes. With none of them set, no
 * size is required, so new "Price on request" products (no sizes yet) are listed too.
 */
function variantFilter(filters: ProductFilters): Prisma.ProductVariantListRelationFilter | undefined {
  const filtering = Boolean(filters.size || filters.colour || filters.minPrice !== undefined || filters.maxPrice !== undefined);
  if (!filtering) return undefined;
  return {
    some: {
      isActive: true,
      ...(filters.size ? { size: { equals: filters.size, mode: "insensitive" } } : {}),
      ...(filters.colour
        ? { colour: { equals: filters.colour, mode: "insensitive" } }
        : {}),
      ...(filters.minPrice !== undefined || filters.maxPrice !== undefined
        ? {
            price: {
              ...(filters.minPrice !== undefined ? { gte: filters.minPrice } : {}),
              ...(filters.maxPrice !== undefined ? { lte: filters.maxPrice } : {}),
            },
          }
        : {}),
    },
  };
}

function productWhere(filters: ProductFilters, categoryIds: string[] | null): Prisma.ProductWhereInput {
  return {
    status: "PUBLISHED",
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(categoryIds ? { categoryId: { in: categoryIds } } : {}),
    ...(filters.search
      ? {
          OR: [
            { name: { contains: filters.search, mode: "insensitive" } },
            { description: { contains: filters.search, mode: "insensitive" } },
            { designNo: { contains: filters.search, mode: "insensitive" } },
          ],
        }
      : {}),
    variants: variantFilter(filters),
  };
}

/** Resolves a category slug to its id plus its active sub-category ids; [] when unknown. */
async function categoryScope(slug: string | undefined) {
  if (!slug) return null;
  const category = await prisma.category.findFirst({
    where: { slug, isActive: true },
    select: { id: true, children: { where: { isActive: true }, select: { id: true } } },
  });
  return category ? [category.id, ...category.children.map((child) => child.id)] : [];
}

export const productSummary = {
  id: true,
  name: true,
  slug: true,
  description: true,
  designNo: true,
  fabric: true,
  design: true,
  badge: true,
  createdAt: true,
  category: { select: { id: true, name: true, slug: true } },
  images: {
    orderBy: { sortOrder: "asc" as const },
    take: 2, // second photo is shown on hover
    select: { id: true, url: true, alt: true },
  },
  variants: {
    where: { isActive: true },
    orderBy: { price: "asc" as const },
    select: {
      id: true,
      sku: true,
      size: true,
      colour: true,
      price: true,
      compareAtPrice: true,
      inventory: { select: { stockOnHand: true, reserved: true, lowStockThreshold: true } },
    },
  },
} satisfies Prisma.ProductSelect;

/** Shoppers see "Only N left" at or below this many, even if the shop's alert level is higher. */
const MAX_ONLY_LEFT = 5;

/**
 * Replaces raw stock with what a shopper may see: in stock or not, and "only N left" when stock
 * is low. Exact stock levels above that are never exposed.
 */
export function exposeAvailability<T extends {
  variants: Array<{
    inventory: { stockOnHand: number; reserved: number; lowStockThreshold: number } | null;
  }>;
}>(product: T) {
  return {
    ...product,
    variants: product.variants.map(({ inventory, ...variant }) => {
      const available = inventory ? Math.max(0, inventory.stockOnHand - inventory.reserved) : 0;
      const lowAt = Math.min(MAX_ONLY_LEFT, Math.max(1, inventory?.lowStockThreshold ?? MAX_ONLY_LEFT));
      return {
        ...variant,
        inStock: available > 0,
        onlyLeft: available > 0 && available <= lowAt ? available : null,
      };
    }),
  };
}

export async function listProducts(filters: ProductFilters) {
  const page = pagination(filters.page, filters.limit);
  const where = productWhere(filters, await categoryScope(filters.category));

  if (filters.sortBy === "price") {
    // A product's price is its cheapest active size, which Prisma cannot sort by directly,
    // so rank the matching ids first and then load just the requested page.
    const ranked = await prisma.product.findMany({
      where,
      select: { id: true, variants: { where: { isActive: true }, orderBy: { price: "asc" }, take: 1, select: { price: true } } },
    });
    const direction = filters.sortOrder === "asc" ? 1 : -1;
    // Products without a price ("Price on request") always go last, whichever way prices are sorted.
    ranked.sort((a, b) => {
      const priceA = a.variants[0] ? Number(a.variants[0].price) : null;
      const priceB = b.variants[0] ? Number(b.variants[0].price) : null;
      if (priceA === null || priceB === null) return priceA === priceB ? 0 : priceA === null ? 1 : -1;
      return direction * (priceA - priceB);
    });
    const ids = ranked.slice(page.skip, page.skip + page.take).map((product) => product.id);
    const rows = await prisma.product.findMany({ where: { id: { in: ids } }, select: productSummary });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const items = ids.flatMap((id) => (byId.has(id) ? [exposeAvailability(byId.get(id)!)] : []));
    return { items, total: ranked.length, meta: page.meta };
  }

  const [items, total] = await prisma.$transaction([
    prisma.product.findMany({
      where,
      orderBy: [{ [filters.sortBy]: filters.sortOrder }, { id: "asc" }],
      skip: page.skip,
      take: page.take,
      select: productSummary,
    }),
    prisma.product.count({ where }),
  ]);

  return { items: items.map(exposeAvailability), total, meta: page.meta };
}

export async function findProductBySlug(slug: string) {
  const product = await prisma.product.findFirst({
    where: { slug, status: "PUBLISHED" },
    select: {
      ...productSummary,
      // Full detail for the product page (never cost, HSN or tax internals).
      work: true, pattern: true, fit: true, neck: true, sleeve: true, occasion: true, care: true,
      origin: true, returnEligible: true, metaTitle: true, metaDescription: true,
      images: {
        orderBy: { sortOrder: "asc" },
        select: { id: true, url: true, alt: true, sortOrder: true },
      },
    },
  });
  return product ? exposeAvailability(product) : null;
}

export async function findProductVariants(id: string) {
  const product = await prisma.product.findFirst({
    where: { id, status: "PUBLISHED" },
    select: {
      variants: {
        where: { isActive: true },
        orderBy: [{ price: "asc" }, { size: "asc" }],
        select: {
          id: true,
          sku: true,
          size: true,
          colour: true,
          price: true,
          compareAtPrice: true,
          inventory: { select: { stockOnHand: true, reserved: true, lowStockThreshold: true } },
        },
      },
    },
  });
  return product ? exposeAvailability(product) : null;
}

export async function listRelatedProducts(id: string, limit: number) {
  const product = await prisma.product.findFirst({
    where: { id, status: "PUBLISHED" },
    select: { categoryId: true },
  });
  if (!product) return null;

  const products = await prisma.product.findMany({
    where: {
      status: "PUBLISHED",
      id: { not: id },
      ...(product.categoryId ? { categoryId: product.categoryId } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: productSummary,
  });
  return products.map(exposeAvailability);
}
