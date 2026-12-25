import type { Prisma } from "../../../../generated/prisma/client.js";
import { prisma } from "../../../config/database.js";
import { pagination } from "../pagination.js";

export async function listCategories(options: {
  page: number;
  limit: number;
  search?: string;
}) {
  const page = pagination(options.page, options.limit);
  const where: Prisma.CategoryWhereInput = {
    isActive: true,
    ...(options.search
      ? { name: { contains: options.search, mode: "insensitive" } }
      : {}),
  };

  const [items, total] = await prisma.$transaction([
    prisma.category.findMany({
      where,
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      skip: page.skip,
      take: page.take,
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        imageUrl: true,
        parentId: true,
        sortOrder: true,
      },
    }),
    prisma.category.count({ where }),
  ]);

  return { items, total, meta: page.meta };
}

export function findCategoryBySlug(slug: string) {
  return prisma.category.findFirst({
    where: { slug, isActive: true },
    select: {
      id: true,
      name: true,
      slug: true,
      description: true,
      imageUrl: true,
      parentId: true,
      children: {
        where: { isActive: true },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        select: { id: true, name: true, slug: true, imageUrl: true },
      },
    },
  });
}
