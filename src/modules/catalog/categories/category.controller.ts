import type { RequestHandler } from "express";
import { sendSuccess } from "../../../utils/api-response.js";
import * as categoryService from "./category.service.js";
import { categoryListSchema, categorySlugSchema } from "./category.validation.js";

export const listCategories: RequestHandler = async (request, response) => {
  const query = categoryListSchema.parse(request.query);
  const result = await categoryService.getCategories(query);
  sendSuccess(response, result.items, {
    meta: { ...result.meta, total: result.total },
  });
};

export const getCategory: RequestHandler = async (request, response) => {
  const { slug } = categorySlugSchema.parse(request.params);
  const category = await categoryService.getCategory(slug);
  sendSuccess(response, category);
};
