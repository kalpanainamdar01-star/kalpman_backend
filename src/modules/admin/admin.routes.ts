/**
 * Admin API. Only /admin/auth/login is public; everything else passes the guard below
 * (valid access token + STAFF/ADMIN/SUPER_ADMIN). Manager-only routes add requireAdminManager.
 * Each feature lives in its own module in this folder.
 */
import { Router } from "express";
import { z } from "zod";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { prisma } from "../../config/database.js";
import { requireAdmin, requireAuth } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { loginGuard, passwordMatches } from "../auth/password.js";
import { adminAfterSalesRouter } from "./aftersales.routes.js";
import { adminBannersRouter } from "./banners.routes.js";
import { adminCatalogRouter } from "./catalog.routes.js";
import { adminCmsRouter } from "./content.routes.js";
import { adminInventoryRouter } from "./inventory.routes.js";
import { adminOrdersRouter } from "./orders.routes.js";
import { adminReportsRouter } from "./reports.routes.js";
import { adminSettingsRouter } from "./settings.routes.js";
import { adminUploadsRouter } from "./uploads.routes.js";
import { adminUsersRouter } from "./users.routes.js";

export const adminRouter = Router();

adminRouter.post("/admin/auth/login", async (request, response) => {
  const input = z.object({
    email: z.email().trim().toLowerCase(),
    password: z.string().min(1).max(128),
  }).parse(request.body);
  loginGuard.check(input.email);
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  // Always run the hash comparison, so the reply time doesn't reveal whether the email exists.
  const matches = await passwordMatches(input.password, user?.passwordHash);
  if (!matches || !user?.isActive || !["STAFF", "ADMIN", "SUPER_ADMIN"].includes(user.role)) {
    loginGuard.fail(input.email);
    throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid admin credentials");
  }
  loginGuard.succeed(input.email);
  const accessToken = jwt.sign({ sub: user.id, jti: crypto.randomUUID() }, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
  const refreshToken = jwt.sign({ sub: user.id, jti: crypto.randomUUID() }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
  const payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as jwt.JwtPayload;
  await prisma.session.create({
    data: { userId: user.id, refreshToken, expiresAt: new Date(Number(payload.exp) * 1000) },
  });
  sendSuccess(response, {
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
    accessToken,
    refreshToken,
  }, { message: "Admin login successful" });
});

adminRouter.use("/admin", requireAuth, requireAdmin);

adminRouter.get("/admin/auth/me", async (request, response) => {
  const user = await prisma.user.findUnique({
    where: { id: request.authUser!.id },
    select: { id: true, email: true, name: true, role: true },
  });
  sendSuccess(response, user);
});

adminRouter.use(
  adminUploadsRouter, adminCatalogRouter, adminInventoryRouter, adminOrdersRouter, adminUsersRouter,
  adminBannersRouter, adminReportsRouter, adminSettingsRouter, adminAfterSalesRouter, adminCmsRouter,
);
