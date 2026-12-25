import { prisma } from "../../../config/database.js";

export async function getCatalogFilters() {
  const [categories, sizes, colours, prices] = await prisma.$transaction([
    prisma.category.findMany({
      where: { isActive: true, products: { some: { status: "PUBLISHED" } } },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, slug: true },
    }),
    prisma.productVariant.findMany({
      where: {
        isActive: true,
        size: { not: null },
        product: { status: "PUBLISHED" },
      },
      distinct: ["size"],
      orderBy: { size: "asc" },
      select: { size: true },
    }),
    prisma.productVariant.findMany({
      where: {
        isActive: true,
        colour: { not: null },
        product: { status: "PUBLISHED" },
      },
      distinct: ["colour"],
      orderBy: { colour: "asc" },
      select: { colour: true },
    }),
    prisma.productVariant.aggregate({
      where: { isActive: true, product: { status: "PUBLISHED" } },
      _min: { price: true },
      _max: { price: true },
    }),
  ]);

  return {
    categories,
    sizes: sizes.flatMap(({ size }) => (size ? [size] : [])),
    colours: colours.flatMap(({ colour }) => (colour ? [colour] : [])),
    price: { min: prices._min.price, max: prices._max.price },
  };
}
