import { z } from "zod";

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export function pagination(page: number, limit: number) {
  return {
    skip: (page - 1) * limit,
    take: limit,
    meta: { page, limit },
  };
}
