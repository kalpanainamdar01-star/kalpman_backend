import type { RequestHandler } from "express";
import { sendSuccess } from "../../../utils/api-response.js";
import { getCatalogFilters } from "./catalog-filters.repository.js";

export const getFilters: RequestHandler = async (_request, response) => {
  sendSuccess(response, await getCatalogFilters());
};
