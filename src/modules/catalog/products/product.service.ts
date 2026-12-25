import { HttpError } from "../../../utils/http-error.js";
import * as productRepository from "./product.repository.js";

type ProductFilters = Parameters<typeof productRepository.listProducts>[0];

export function getProducts(filters: ProductFilters) {
  return productRepository.listProducts(filters);
}

export function searchProducts(
  query: string,
  page: number,
  limit: number,
) {
  return productRepository.listProducts({
    page,
    limit,
    search: query,
    sortBy: "createdAt",
    sortOrder: "desc",
  });
}

export async function getProduct(slug: string) {
  const product = await productRepository.findProductBySlug(slug);
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  return product;
}

export async function getProductVariants(id: string) {
  const product = await productRepository.findProductVariants(id);
  if (!product) throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  return product.variants;
}

export async function getRelatedProducts(id: string, limit: number) {
  const products = await productRepository.listRelatedProducts(id, limit);
  if (products === null) {
    throw new HttpError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }
  return products;
}
