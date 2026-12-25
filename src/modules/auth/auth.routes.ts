import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { prisma } from "../../config/database.js";
import { requireAuth } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import {
  hashPassword, loginGuard, newPasswordSchema, passwordFingerprint, passwordMatches, sendPasswordLink, verifyResetToken,
} from "./password.js";

export const authRouter = Router();

const credentialsSchema = z.object({
  email: z.email().trim().toLowerCase(),
  password: newPasswordSchema,
  name: z.string().trim().min(1).max(120).optional(),
  phone: z.string().trim().regex(/^\+?[0-9 -]{8,20}$/, "Enter a valid phone number").optional(),
});

function accessToken(userId: string) {
  return jwt.sign({ sub: userId, jti: crypto.randomUUID() }, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
}

async function refreshToken(userId: string) {
  const token = jwt.sign({ sub: userId, jti: crypto.randomUUID() }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN as jwt.SignOptions["expiresIn"],
  });
  const payload = jwt.verify(token, env.JWT_REFRESH_SECRET) as jwt.JwtPayload;
  await prisma.session.create({
    data: {
      userId,
      refreshToken: token,
      expiresAt: new Date(Number(payload.exp) * 1000),
    },
  });
  return token;
}

async function authResponse(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, phone: true, name: true, avatarUrl: true, role: true, isActive: true },
  });
  if (!user || !user.isActive) throw new HttpError(401, "UNAUTHORIZED", "Account is not available");
  // Housekeeping: drop this user's expired sessions so the table doesn't grow forever.
  await prisma.session.deleteMany({ where: { userId, expiresAt: { lte: new Date() } } });
  const { isActive: _isActive, ...publicUser } = user;
  return {
    user: publicUser,
    accessToken: accessToken(user.id),
    refreshToken: await refreshToken(user.id),
  };
}

authRouter.post("/auth/register", async (request, response) => {
  const input = credentialsSchema.parse(request.body);
  if (await prisma.user.findUnique({ where: { email: input.email } })) {
    throw new HttpError(409, "EMAIL_ALREADY_EXISTS", "Email is already registered");
  }
  const user = await prisma.user.create({
    data: {
      email: input.email,
      phone: input.phone,
      name: input.name,
      passwordHash: await hashPassword(input.password),
    },
  });
  sendSuccess(response, await authResponse(user.id), { status: 201, message: "Account created successfully" });
});

authRouter.post("/auth/login", async (request, response) => {
  const input = z.object({ email: z.email().trim().toLowerCase(), password: z.string().min(1).max(128) }).parse(request.body);
  loginGuard.check(input.email);
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!(await passwordMatches(input.password, user?.passwordHash)) || !user?.isActive) {
    loginGuard.fail(input.email);
    throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }
  loginGuard.succeed(input.email);
  sendSuccess(response, await authResponse(user.id), { message: "Login successful" });
});

authRouter.post("/auth/refresh", async (request, response) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(1) }).parse(request.body);
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;
  } catch {
    throw new HttpError(401, "UNAUTHORIZED", "Invalid or expired refresh token");
  }
  // Delete-and-count is atomic: if two requests race with the same token, only one wins.
  const consumed = await prisma.session.deleteMany({
    where: { refreshToken, userId: String(payload.sub), expiresAt: { gt: new Date() } },
  });
  if (consumed.count !== 1) {
    throw new HttpError(401, "UNAUTHORIZED", "Refresh session not found");
  }
  sendSuccess(response, await authResponse(String(payload.sub)), { message: "Token refreshed" });
});

authRouter.post("/auth/logout", requireAuth, async (request, response) => {
  const { refreshToken } = z.object({ refreshToken: z.string().optional() }).parse(request.body);
  if (refreshToken) {
    await prisma.session.deleteMany({ where: { refreshToken, userId: request.authUser!.id } });
  } else {
    await prisma.session.deleteMany({ where: { userId: request.authUser!.id } });
  }
  sendSuccess(response, { loggedOut: true }, { message: "Logout successful" });
});

// ---------- Forgot / reset password ----------

authRouter.post("/auth/forgot-password", async (request, response) => {
  const { email } = z.object({ email: z.email().trim().toLowerCase() }).parse(request.body);
  const user = await prisma.user.findUnique({ where: { email } });
  // Same answer whether or not the account exists, so emails can't be probed.
  if (user && user.isActive) {
    await sendPasswordLink(user, "reset", request.log);
  }
  sendSuccess(response, { sent: true }, { message: "If that email is registered, a reset link has been sent." });
});
authRouter.post("/auth/reset-password", async (request, response) => {
  const input = z.object({ token: z.string().min(10).max(2000), password: newPasswordSchema }).parse(request.body);
  const payload = verifyResetToken(input.token);
  const user = await prisma.user.findUnique({ where: { id: String(payload.sub) } });
  if (!user || !user.isActive || payload.fp !== passwordFingerprint(user.passwordHash)) {
    throw new HttpError(400, "INVALID_RESET_LINK", "This reset link is invalid or has already been used");
  }
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(input.password) } }),
    prisma.session.deleteMany({ where: { userId: user.id } }),
  ]);
  loginGuard.succeed(user.email);
  sendSuccess(response, { reset: true }, { message: "Password updated. Sign in with your new password." });
});

authRouter.get("/auth/me", requireAuth, async (request, response) => {
  const user = await prisma.user.findUnique({
    where: { id: request.authUser!.id },
    select: { id: true, email: true, phone: true, name: true, avatarUrl: true, role: true, createdAt: true },
  });
  sendSuccess(response, user);
});
