import type { RequestHandler } from "express";
import { sendSuccess } from "../../../utils/api-response.js";
import { HttpError } from "../../../utils/http-error.js";
import * as productService from "./product.service.js";
import {
  productIdSchema,
  productListSchema,
  productSlugSchema,
  searchSchema,
} from "./product.validation.js";

export const listProducts: RequestHandler = async (request, response) => {
  const filters = productListSchema.parse(request.query);
  const result = await productService.getProducts(filters);
  sendSuccess(response, result.items, {
    meta: { ...result.meta, total: result.total },
  });
};

export const searchProducts: RequestHandler = async (request, response) => {
  const query = searchSchema.parse(request.query);
  const result = await productService.searchProducts(query.q, query.page, query.limit);
  sendSuccess(response, result.items, {
    meta: { ...result.meta, total: result.total },
  });
};

export const getProduct: RequestHandler = async (request, response) => {
  const { slug } = productSlugSchema.parse(request.params);
  sendSuccess(response, await productService.getProduct(slug));
};

export const getProductVariants: RequestHandler = async (request, response) => {
  const { id } = productIdSchema.parse(request.params);
  sendSuccess(response, await productService.getProductVariants(id));
};

export const getRelatedProducts: RequestHandler = async (request, response) => {
  const { id } = productIdSchema.parse(request.params);
  const limitValue = request.query.limit ?? "8";
  const limit = Number(limitValue);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new HttpError(422, "VALIDATION_ERROR", "limit must be an integer between 1 and 20");
  }
  sendSuccess(response, await productService.getRelatedProducts(id, limit));
};
