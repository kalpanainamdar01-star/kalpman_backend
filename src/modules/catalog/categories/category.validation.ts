import { z } from "zod";
import { paginationSchema } from "../pagination.js";

export const categoryListSchema = paginationSchema.extend({
  search: z.string().trim().min(1).max(100).optional(),
});

export const categorySlugSchema = z.object({
  slug: z.string().trim().min(1).max(160),
});
