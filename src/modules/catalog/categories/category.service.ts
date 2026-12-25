import { HttpError } from "../../../utils/http-error.js";
import * as categoryRepository from "./category.repository.js";

export function getCategories(options: {
  page: number;
  limit: number;
  search?: string;
}) {
  return categoryRepository.listCategories(options);
}

export async function getCategory(slug: string) {
  const category = await categoryRepository.findCategoryBySlug(slug);
  if (!category) {
    throw new HttpError(404, "CATEGORY_NOT_FOUND", "Category not found");
  }
  return category;
}
