/**
 * Staff accounts (roles and access) and customer accounts.
 *
 * Admins never choose or see anyone else's password. A new account gets an invite link to set
 * its own password, and an existing one can be sent a reset link. Passwords are stored only as
 * bcrypt hashes.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { pagination } from "../catalog/pagination.js";
import { requireAdminManager } from "../../middleware/auth.js";
import { sendPasswordLink, unusablePasswordHash } from "../auth/password.js";

export const adminUsersRouter = Router();

const staffRoles = ["STAFF", "ADMIN"] as const;
const accountSelect = {
  id: true,
  email: true,
  phone: true,
  name: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

const phoneSchema = z.string().trim().regex(/^\+?[0-9 -]{8,20}$/, "Enter a valid phone number");
const statusFilter = z.enum(["active", "inactive", "blocked", "disabled"]).optional();

function uniqueError(error: unknown): never {
  if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
    throw new HttpError(409, "ACCOUNT_ALREADY_EXISTS", "That email or phone number is already used by another account");
  }
  throw error;
}

/** Signing out everywhere after a password change or block, so old logins stop working at once. */
async function revokeSessions(userId: string) {
  await prisma.session.deleteMany({ where: { userId } });
}

/** "Last active" = newest login session (sessions are re-issued on every sign-in and token refresh). */
async function withLastActive<T extends { id: string }>(accounts: T[]) {
  const ids = accounts.map((account) => account.id);
  const rows = ids.length
    ? await prisma.session.groupBy({ by: ["userId"], where: { userId: { in: ids } }, _max: { createdAt: true } })
    : [];
  const last = new Map(rows.map((row) => [row.userId, row._max.createdAt]));
  return accounts.map((account) => ({ ...account, lastActiveAt: last.get(account.id) ?? null }));
}

/** Creates the link for an account and says how it was delivered. */
async function passwordLink(userId: string, kind: "reset" | "invite", request: Request) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true, name: true, passwordHash: true, isActive: true } });
  if (!user.isActive) throw new HttpError(409, "ACCOUNT_BLOCKED", "This account is inactive. Activate it before sending a password link.");
  return sendPasswordLink(user, kind, request.log, true);
}

function linkMessage(result: { emailed: boolean; devLink?: string }, kind: "reset" | "invite", email: string) {
  if (result.emailed) return kind === "invite" ? `Invite sent to ${email} to set their password` : `Password reset link sent to ${email}`;
  if (result.devLink) return "Copy the link below and send it to the customer on WhatsApp. It works for 30 minutes (3 days for an invite).";
  return "The account is ready, but the email could not be sent. Check the email settings, then use “Send reset link”.";
}

function assertCanManageAccount(actorRole: string, targetRole: string) {
  if (!["STAFF", "ADMIN", "SUPER_ADMIN"].includes(targetRole)) {
    throw new HttpError(404, "USER_NOT_FOUND", "Admin account not found");
  }
  if (actorRole !== "SUPER_ADMIN" && targetRole === "SUPER_ADMIN") {
    throw new HttpError(403, "FORBIDDEN", "Only a super admin may manage super admin accounts");
  }
}

adminUsersRouter.get("/admin/users", requireAdminManager, async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    role: z.enum(["STAFF", "ADMIN", "SUPER_ADMIN"]).optional(),
    isActive: z.enum(["true", "false"]).optional(),
    status: statusFilter,
    search: z.string().trim().max(100).optional(),
  }).parse(request.query);
  if (query.status) query.isActive = query.status === "active" ? "true" : "false";
  const actorRole = request.authUser!.role;
  if (actorRole !== "SUPER_ADMIN" && query.role === "SUPER_ADMIN") {
    throw new HttpError(403, "FORBIDDEN", "Only a super admin may view super admin accounts");
  }
  const page = pagination(query.page, query.limit);
  const roles: ("STAFF" | "ADMIN" | "SUPER_ADMIN")[] =
    actorRole === "SUPER_ADMIN" ? ["STAFF", "ADMIN", "SUPER_ADMIN"] : [...staffRoles];
  const where = {
    role: query.role ? query.role : { in: roles },
    ...(query.isActive ? { isActive: query.isActive === "true" } : {}),
    ...(query.search ? {
      OR: [
        { name: { contains: query.search, mode: "insensitive" as const } },
        { email: { contains: query.search, mode: "insensitive" as const } },
      ],
    } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: accountSelect,
      orderBy: { createdAt: "desc" },
      skip: page.skip,
      take: page.take,
    }),
    prisma.user.count({ where }),
  ]);
  sendSuccess(response, await withLastActive(items), { meta: { ...page.meta, total } });
});

adminUsersRouter.post("/admin/users", requireAdminManager, async (request, response) => {
  const input = z.object({
    email: z.email().trim().toLowerCase(),
    name: z.string().trim().min(1).max(120).optional(),
    phone: phoneSchema.optional(),
    role: z.enum(["STAFF", "ADMIN", "SUPER_ADMIN"]).default("ADMIN"),
    isActive: z.boolean().default(true),
  }).parse(request.body);
  assertCanManageAccount(request.authUser!.role, input.role);

  const user = await prisma.user.create({
    data: {
      email: input.email,
      passwordHash: await unusablePasswordHash(),
      name: input.name,
      phone: input.phone,
      role: input.role,
      isActive: input.isActive,
    },
    select: accountSelect,
  }).catch(uniqueError);
  const invite = user.isActive ? await passwordLink(user.id, "invite", request) : { emailed: false };
  sendSuccess(response, { ...user, invite }, {
    status: 201,
    message: user.isActive ? `Admin account created. ${linkMessage(invite, "invite", user.email)}` : "Admin account created (inactive)",
  });
});

adminUsersRouter.patch("/admin/users/:id", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    email: z.email().trim().toLowerCase().optional(),
    name: z.string().trim().min(1).max(120).nullable().optional(),
    phone: phoneSchema.nullable().optional(),
    role: z.enum(["STAFF", "ADMIN", "SUPER_ADMIN"]).optional(),
    isActive: z.boolean().optional(),
  }).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: "At least one account field must be provided",
  }).parse(request.body);
  const actor = request.authUser!;
  if (id === actor.id && input.isActive === false) {
    throw new HttpError(409, "SELF_DEACTIVATION_FORBIDDEN", "You cannot deactivate your own account");
  }
  if (id === actor.id && input.role !== undefined && input.role !== actor.role) {
    throw new HttpError(409, "SELF_ROLE_CHANGE_FORBIDDEN", "You cannot change your own role");
  }
  if (input.role) assertCanManageAccount(actor.role, input.role);
  const data = input;

  const user = await prisma.$transaction(async (transaction) => {
    const target = await transaction.user.findUnique({ where: { id }, select: { role: true, isActive: true } });
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "Admin account not found");
    assertCanManageAccount(actor.role, target.role);
    const losesSuperAdmin = target.role === "SUPER_ADMIN" && target.isActive &&
      ((input.role !== undefined && input.role !== "SUPER_ADMIN") || input.isActive === false);
    if (losesSuperAdmin && await transaction.user.count({ where: { role: "SUPER_ADMIN", isActive: true } }) <= 1) {
      throw new HttpError(409, "LAST_SUPER_ADMIN", "This is the only active super admin. Make someone else super admin first.");
    }
    const updated = await transaction.user.updateMany({
      where: {
        id,
        ...(actor.role === "SUPER_ADMIN" ? {} : { role: { in: [...staffRoles] } }),
      },
      data,
    });
    if (updated.count !== 1) {
      throw new HttpError(403, "FORBIDDEN", "Only a super admin may manage super admin accounts");
    }
    return transaction.user.findUniqueOrThrow({ where: { id }, select: accountSelect });
  }).catch(uniqueError);
  if (input.isActive === false) await revokeSessions(id);
  const message = input.isActive === false ? "Admin account deactivated and signed out"
    : input.isActive === true && Object.keys(input).length === 1 ? "Admin account activated"
    : "Admin account updated";
  sendSuccess(response, user, { message });
});

adminUsersRouter.post("/admin/users/:id/password-link", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const target = await prisma.user.findUnique({ where: { id }, select: { role: true, email: true } });
  if (!target) throw new HttpError(404, "USER_NOT_FOUND", "Admin account not found");
  assertCanManageAccount(request.authUser!.role, target.role);
  const result = await passwordLink(id, "reset", request);
  sendSuccess(response, result, { message: linkMessage(result, "reset", target.email) });
});

adminUsersRouter.delete("/admin/users/:id", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const actor = request.authUser!;
  if (id === actor.id) throw new HttpError(409, "SELF_DELETE_FORBIDDEN", "You cannot delete your own account");
  await prisma.$transaction(async (transaction) => {
    const target = await transaction.user.findUnique({ where: { id }, select: { role: true, isActive: true } });
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "Admin account not found");
    assertCanManageAccount(actor.role, target.role);
    if (target.role === "SUPER_ADMIN" && target.isActive &&
        await transaction.user.count({ where: { role: "SUPER_ADMIN", isActive: true } }) <= 1) {
      throw new HttpError(409, "LAST_SUPER_ADMIN", "You cannot delete the only active super admin");
    }
    await transaction.user.delete({ where: { id } });
  });
  sendSuccess(response, { deleted: true }, { message: "Admin account deleted" });
});

/** Adds order count, total spent (cancelled excluded) and last order date to each customer. */
async function withOrderStats<T extends { id: string }>(customers: T[]) {
  const ids = customers.map((customer) => customer.id);
  const [all, spent] = ids.length ? await Promise.all([
    prisma.order.groupBy({ by: ["userId"], where: { userId: { in: ids } }, _count: { _all: true }, _max: { createdAt: true } }),
    prisma.order.groupBy({ by: ["userId"], where: { userId: { in: ids }, status: { not: "CANCELLED" }, paymentStatus: { not: "EXPIRED" } }, _sum: { totalPaise: true } }),
  ]) : [[], []];
  const counts = new Map(all.map((row) => [row.userId, row]));
  const totals = new Map(spent.map((row) => [row.userId, row._sum.totalPaise ?? 0]));
  return customers.map((customer) => ({
    ...customer,
    orderCount: counts.get(customer.id)?._count._all ?? 0,
    lastOrderAt: counts.get(customer.id)?._max.createdAt ?? null,
    totalSpentPaise: totals.get(customer.id) ?? 0,
  }));
}

adminUsersRouter.get("/admin/customers", requireAdminManager, async (request, response) => {
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    isActive: z.enum(["true", "false"]).optional(),
    status: statusFilter,
    search: z.string().trim().max(100).optional(),
  }).parse(request.query);
  if (query.status) query.isActive = query.status === "active" ? "true" : "false";
  const page = pagination(query.page, query.limit);
  const where = {
    role: "CUSTOMER" as const,
    ...(query.isActive ? { isActive: query.isActive === "true" } : {}),
    ...(query.search ? {
      OR: [
        { name: { contains: query.search, mode: "insensitive" as const } },
        { email: { contains: query.search, mode: "insensitive" as const } },
        { phone: { contains: query.search, mode: "insensitive" as const } },
      ],
    } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.user.findMany({ where, select: accountSelect, orderBy: { createdAt: "desc" }, skip: page.skip, take: page.take }),
    prisma.user.count({ where }),
  ]);
  sendSuccess(response, await withLastActive(await withOrderStats(items)), { meta: { ...page.meta, total } });
});

adminUsersRouter.post("/admin/customers", requireAdminManager, async (request, response) => {
  const input = z.object({
    email: z.email().trim().toLowerCase(),
    name: z.string().trim().min(1).max(120),
    phone: phoneSchema.optional(),
    isActive: z.boolean().default(true),
  }).parse(request.body);
  const customer = await prisma.user.create({
    data: { ...input, passwordHash: await unusablePasswordHash(), role: "CUSTOMER" },
    select: accountSelect,
  }).catch(uniqueError);
  const invite = customer.isActive ? await passwordLink(customer.id, "invite", request) : { emailed: false };
  sendSuccess(response, { ...customer, invite }, {
    status: 201,
    message: customer.isActive ? `Customer created. ${linkMessage(invite, "invite", customer.email)}` : "Customer created (inactive)",
  });
});

adminUsersRouter.patch("/admin/customers/:id", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const input = z.object({
    email: z.email().trim().toLowerCase().optional(),
    name: z.string().trim().min(1).max(120).nullable().optional(),
    phone: phoneSchema.nullable().optional(),
    isActive: z.boolean().optional(),
  }).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: "Nothing to update",
  }).parse(request.body);
  const updated = await prisma.user.updateMany({ where: { id, role: "CUSTOMER" }, data: input }).catch(uniqueError);
  if (updated.count === 0) throw new HttpError(404, "CUSTOMER_NOT_FOUND", "Customer not found");
  if (input.isActive === false) await revokeSessions(id);
  const customer = await prisma.user.findUnique({ where: { id }, select: accountSelect });
  const message = input.isActive === false ? "Customer deactivated and signed out"
    : input.isActive === true && Object.keys(input).length === 1 ? "Customer activated" : "Customer updated";
  sendSuccess(response, customer, { message });
});

adminUsersRouter.post("/admin/customers/:id/password-link", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const customer = await prisma.user.findFirst({ where: { id, role: "CUSTOMER" }, select: { email: true } });
  if (!customer) throw new HttpError(404, "CUSTOMER_NOT_FOUND", "Customer not found");
  const result = await passwordLink(id, "reset", request);
  sendSuccess(response, result, { message: linkMessage(result, "reset", customer.email) });
});

adminUsersRouter.delete("/admin/customers/:id", requireAdminManager, async (request, response) => {
  const { id } = z.object({ id: z.uuid() }).parse(request.params);
  const customer = await prisma.user.findFirst({ where: { id, role: "CUSTOMER" }, select: { id: true } });
  if (!customer) throw new HttpError(404, "CUSTOMER_NOT_FOUND", "Customer not found");
  // Orders are business records (tax, refunds), so customers who have ordered are blocked, not erased.
  if (await prisma.order.count({ where: { userId: id } }) > 0) {
    throw new HttpError(409, "CUSTOMER_HAS_ORDERS", "This customer has orders, so they can't be deleted. Block them instead.");
  }
  await prisma.user.delete({ where: { id } }); // addresses, cart, wishlist, reviews and sessions go with it
  sendSuccess(response, { deleted: true }, { message: "Customer deleted" });
});
