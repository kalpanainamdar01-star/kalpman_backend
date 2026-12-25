import { z } from "zod";
import { paginationSchema } from "../pagination.js";

const sortBySchema = z.enum(["createdAt", "name", "price"]);

export const productListSchema = paginationSchema.extend({
  search: z.string().trim().min(1).max(100).optional(),
  categoryId: z.string().uuid().optional(),
  category: z.string().trim().min(1).max(160).optional(),
  size: z.string().trim().min(1).max(40).optional(),
  colour: z.string().trim().min(1).max(60).optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  sortBy: sortBySchema.default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).refine(
  (filters) => filters.minPrice === undefined || filters.maxPrice === undefined || filters.minPrice <= filters.maxPrice,
  { message: "minPrice must be less than or equal to maxPrice", path: ["minPrice"] },
);

export const productSlugSchema = z.object({
  slug: z.string().trim().min(1).max(180),
});

export const productIdSchema = z.object({
  id: z.string().uuid(),
});

export const searchSchema = paginationSchema.extend({
  q: z.string().trim().min(1).max(100),
});
