import "dotenv/config";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";

/**
 * Creates an admin-panel account, or resets the password of an existing one.
 *
 *   ADMIN_EMAIL     required
 *   ADMIN_PASSWORD  required (8+ characters)
 *   ADMIN_ROLE      optional: STAFF | ADMIN | SUPER_ADMIN
 *                   new account → defaults to ADMIN
 *                   existing account → keeps its current role unless you set this
 *   ADMIN_NAME      optional (new account defaults to "Store Administrator")
 */
const optional = <T extends z.ZodType>(schema: T) => schema.optional().or(z.literal("").transform(() => undefined));

const adminConfig = z.object({
  DATABASE_URL: z.string().min(1),
  ADMIN_EMAIL: z.email().trim().toLowerCase(),
  ADMIN_PASSWORD: z.string().min(8).max(128),
  ADMIN_ROLE: optional(z.enum(["STAFF", "ADMIN", "SUPER_ADMIN"])),
  ADMIN_NAME: optional(z.string().trim().min(1).max(120)),
}).parse(process.env);

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: adminConfig.DATABASE_URL }),
});

try {
  const passwordHash = await bcrypt.hash(adminConfig.ADMIN_PASSWORD, 12);
  const existing = await prisma.user.findUnique({ where: { email: adminConfig.ADMIN_EMAIL } });

  if (existing) {
    if (existing.role === "CUSTOMER" && !adminConfig.ADMIN_ROLE) {
      throw new Error(`${existing.email} is a customer account. Set ADMIN_ROLE (STAFF, ADMIN or SUPER_ADMIN) to give it admin access.`);
    }
    const role = adminConfig.ADMIN_ROLE ?? existing.role;
    await prisma.$transaction([
      prisma.user.update({
        where: { id: existing.id },
        data: {
          passwordHash,
          role,
          isActive: true,
          ...(adminConfig.ADMIN_NAME ? { name: adminConfig.ADMIN_NAME } : {}),
        },
      }),
      // A password reset signs the account out everywhere.
      prisma.session.deleteMany({ where: { userId: existing.id } }),
    ]);
    console.log(`Password reset for ${existing.email} (role: ${role}). Old sessions were signed out.`);
  } else {
    const role = adminConfig.ADMIN_ROLE ?? "ADMIN";
    await prisma.user.create({
      data: {
        email: adminConfig.ADMIN_EMAIL,
        name: adminConfig.ADMIN_NAME ?? "Store Administrator",
        passwordHash,
        role,
      },
    });
    console.log(`Admin account created for ${adminConfig.ADMIN_EMAIL} (role: ${role}).`);
  }
} finally {
  await prisma.$disconnect();
}
