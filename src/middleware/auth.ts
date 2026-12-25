import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { prisma } from "../config/database.js";
import { HttpError } from "../utils/http-error.js";

export type AuthUser = {
  id: string;
  email: string;
  role: "CUSTOMER" | "STAFF" | "ADMIN" | "SUPER_ADMIN";
};

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

export async function requireAuth(request: Request, _response: Response, next: NextFunction) {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) {
    next(new HttpError(401, "UNAUTHORIZED", "Authentication required"));
    return;
  }

  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(authorization.slice(7), env.JWT_ACCESS_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;
  } catch {
    next(new HttpError(401, "UNAUTHORIZED", "Invalid or expired access token"));
    return;
  }

  const user = await prisma.user.findUnique({
    where: { id: String(payload.sub) },
    select: { id: true, email: true, role: true, isActive: true },
  });
  if (!user || !user.isActive) {
    next(new HttpError(401, "UNAUTHORIZED", "Authentication required"));
    return;
  }
  request.authUser = user;
  next();
}

export function requireAdmin(request: Request, _response: Response, next: NextFunction) {
  if (!request.authUser || !["STAFF", "ADMIN", "SUPER_ADMIN"].includes(request.authUser.role)) {
    next(new HttpError(403, "FORBIDDEN", "Admin access required"));
    return;
  }
  next();
}

export function requireAdminManager(request: Request, _response: Response, next: NextFunction) {
  if (!request.authUser || !["ADMIN", "SUPER_ADMIN"].includes(request.authUser.role)) {
    next(new HttpError(403, "FORBIDDEN", "Admin or super admin access required"));
    return;
  }
  next();
}

export function requireSuperAdmin(request: Request, _response: Response, next: NextFunction) {
  if (!request.authUser || request.authUser.role !== "SUPER_ADMIN") {
    next(new HttpError(403, "FORBIDDEN", "Super admin access required"));
    return;
  }
  next();
}
