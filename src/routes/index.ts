import { Router } from "express";
import { publicRouter } from "./public.routes.js";
import { adminRouter } from "../modules/admin/admin.routes.js";

export const apiRouter = Router();

apiRouter.use(adminRouter);
apiRouter.use(publicRouter);
