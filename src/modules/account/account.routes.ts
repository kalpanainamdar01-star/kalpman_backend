import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { requireAuth } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { hashPassword, newPasswordSchema, passwordMatches } from "../auth/password.js";
import { deleteCmsImage, receiveCmsImage, uploadCmsImage } from "../admin/uploads.routes.js";

export const accountRouter = Router();

// Scope auth to this router's own paths so public routes registered later stay public.
accountRouter.use(["/account", "/addresses"], requireAuth);

const phoneSchema = z.string().trim().regex(/^\+?[0-9 -]{8,20}$/, "Enter a valid phone number");

accountRouter.get("/account/profile", async (request, response) => {
  const user = await prisma.user.findUnique({
    where: { id: request.authUser!.id },
    select: { id: true, email: true, phone: true, name: true, avatarUrl: true, role: true, createdAt: true },
  });
  sendSuccess(response, user);
});

accountRouter.patch("/account/profile", async (request, response) => {
  const input = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    phone: phoneSchema.optional(),
    currentPassword: z.string().min(1).max(128).optional(),
    password: newPasswordSchema.optional(),
  }).parse(request.body);
  const userId = request.authUser!.id;
  if (input.password) {
    // A stolen access token alone must not be enough to take over the account.
    const existing = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
    if (!input.currentPassword || !(await passwordMatches(input.currentPassword, existing.passwordHash))) {
      throw new HttpError(401, "INVALID_CURRENT_PASSWORD", "Current password is incorrect");
    }
    if (input.currentPassword === input.password) {
      throw new HttpError(422, "SAME_PASSWORD", "Choose a password different from your current one");
    }
  }
  const passwordHash = input.password ? await hashPassword(input.password) : undefined;
  const user = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: userId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(passwordHash ? { passwordHash } : {}),
      },
      select: { id: true, email: true, phone: true, name: true, avatarUrl: true, role: true },
    });
    // A password change signs out every device.
    if (passwordHash) await tx.session.deleteMany({ where: { userId } });
    return updated;
  });
  sendSuccess(response, user, { message: "Profile updated successfully" });
});

/** Profile photo: the shopper picks an image file; it is stored on Cloudinary and the old one is removed. */
accountRouter.post("/account/avatar", receiveCmsImage, async (request, response) => {
  const file = request.file;
  if (!file) throw new HttpError(400, "IMAGE_REQUIRED", "Choose a photo to upload.");
  const userId = request.authUser!.id;
  const before = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { avatarId: true } });
  const uploaded = await uploadCmsImage(file, "avatars");
  const user = await prisma.user.update({
    where: { id: userId },
    data: { avatarUrl: uploaded.url, avatarId: uploaded.publicId },
    select: { id: true, email: true, phone: true, name: true, avatarUrl: true, role: true },
  });
  if (before.avatarId) await deleteCmsImage(before.avatarId).catch((error) => request.log.warn({ err: error }, "Old profile photo not removed"));
  sendSuccess(response, user, { status: 201, message: "Profile photo updated" });
});

accountRouter.delete("/account/avatar", async (request, response) => {
  const userId = request.authUser!.id;
  const before = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { avatarId: true } });
  const user = await prisma.user.update({
    where: { id: userId },
    data: { avatarUrl: null, avatarId: null },
    select: { id: true, email: true, phone: true, name: true, avatarUrl: true, role: true },
  });
  if (before.avatarId) await deleteCmsImage(before.avatarId).catch((error) => request.log.warn({ err: error }, "Old profile photo not removed"));
  sendSuccess(response, user, { message: "Profile photo removed" });
});

const addressSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: phoneSchema,
  line1: z.string().trim().min(1).max(300),
  line2: z.string().trim().max(300).optional(),
  city: z.string().trim().min(1).max(120),
  state: z.string().trim().min(1).max(120),
  postalCode: z.string().trim().regex(/^[1-9][0-9]{5}$/, "Enter a valid 6-digit PIN code"),
  country: z.string().trim().min(2).max(100).default("India"),
  isDefault: z.boolean().optional(),
});

accountRouter.get("/addresses", async (request, response) => {
  sendSuccess(response, await prisma.address.findMany({
    where: { userId: request.authUser!.id },
    orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
  }));
});

accountRouter.post("/addresses", async (request, response) => {
  const input = addressSchema.parse(request.body);
  if (await prisma.address.count({ where: { userId: request.authUser!.id } }) >= 20) {
    throw new HttpError(409, "ADDRESS_LIMIT", "You can save up to 20 addresses");
  }
  const address = await prisma.$transaction(async (transaction) => {
    if (input.isDefault) {
      await transaction.address.updateMany({
        where: { userId: request.authUser!.id, isDefault: true },
        data: { isDefault: false },
      });
    }
    return transaction.address.create({
      data: { ...input, userId: request.authUser!.id },
    });
  });
  sendSuccess(response, address, { status: 201, message: "Address created successfully" });
});

accountRouter.patch("/addresses/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = addressSchema.partial().parse(request.body);
  const existing = await prisma.address.findFirst({ where: { id, userId: request.authUser!.id } });
  if (!existing) throw new HttpError(404, "ADDRESS_NOT_FOUND", "Address not found");
  const address = await prisma.$transaction(async (transaction) => {
    if (input.isDefault) {
      await transaction.address.updateMany({
        where: { userId: request.authUser!.id, isDefault: true },
        data: { isDefault: false },
      });
    }
    return transaction.address.update({ where: { id }, data: input });
  });
  sendSuccess(response, address, { message: "Address updated successfully" });
});

accountRouter.delete("/addresses/:id", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const deleted = await prisma.address.deleteMany({ where: { id, userId: request.authUser!.id } });
  if (deleted.count === 0) throw new HttpError(404, "ADDRESS_NOT_FOUND", "Address not found");
  sendSuccess(response, { deleted: true }, { message: "Address deleted successfully" });
});

accountRouter.patch("/addresses/:id/default", async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const address = await prisma.address.findFirst({ where: { id, userId: request.authUser!.id } });
  if (!address) throw new HttpError(404, "ADDRESS_NOT_FOUND", "Address not found");
  await prisma.$transaction([
    prisma.address.updateMany({
      where: { userId: request.authUser!.id, isDefault: true },
      data: { isDefault: false },
    }),
    prisma.address.update({ where: { id }, data: { isDefault: true } }),
  ]);
  sendSuccess(response, { id, isDefault: true }, { message: "Default address updated" });
});
