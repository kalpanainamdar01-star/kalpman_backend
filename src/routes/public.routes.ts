import { Router } from "express";
import { categoryRouter } from "../modules/catalog/categories/category.routes.js";
import { healthRouter } from "../modules/health/health.routes.js";
import { getFilters } from "../modules/catalog/products/catalog-filters.controller.js";
import * as productController from "../modules/catalog/products/product.controller.js";
import { productRouter } from "../modules/catalog/products/product.routes.js";
import { collectionRouter } from "../modules/catalog/collections/collection.routes.js";
import { cmsRouter } from "../modules/cms/cms.routes.js";
import { authRouter } from "../modules/auth/auth.routes.js";
import { accountRouter } from "../modules/account/account.routes.js";
import { cartWishlistRouter } from "../modules/cart/cart-wishlist.routes.js";
import { checkoutRouter } from "../modules/checkout/checkout.routes.js";
import { ordersRouter } from "../modules/orders/orders.routes.js";

export const publicRouter = Router();

publicRouter.use(healthRouter);
publicRouter.use(cmsRouter);
publicRouter.use(authRouter);
publicRouter.get("/search", productController.searchProducts);
publicRouter.get("/filters", getFilters);
publicRouter.use("/categories", categoryRouter);
publicRouter.use("/collections", collectionRouter);
publicRouter.use("/products", productRouter);
publicRouter.use(accountRouter);
publicRouter.use(cartWishlistRouter);
publicRouter.use(checkoutRouter);
publicRouter.use(ordersRouter);
