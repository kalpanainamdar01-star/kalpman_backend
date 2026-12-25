/**
 * Password rules shared by the shop and the admin.
 *
 * - Passwords are only ever stored as bcrypt hashes. Nobody, including admins, can read one.
 * - Admins never type or see another person's password: they send a reset link (or an invite
 *   for a new account) and the person chooses their own.
 * - Repeated wrong passwords for one email are slowed down (see `loginGuard`).
 */
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { Request } from "express";
import { Resend } from "resend";
import { z } from "zod";
import { env } from "../../config/env.js";
import { HttpError } from "../../utils/http-error.js";

/** For new passwords only. Sign-in accepts any stored password, so older accounts keep working. */
export const newPasswordSchema = z.string()
  .min(5, "Password must be at least 5 characters")
  .max(128, "Password must be at most 128 characters")
  .regex(/[A-Za-z]/, "Password must contain a letter")
  .regex(/[0-9]/, "Password must contain a number");

export const hashPassword = (password: string) => bcrypt.hash(password, 12);

/** A hash nobody knows the password for: used for invited accounts until they set their own. */
export const unusablePasswordHash = () => bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);

// A real hash to compare against when the email doesn't exist, so the response takes the same
// time either way and can't be used to discover which emails are registered.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 12);

/** Compares in constant-ish time whether or not the account exists. */
export async function passwordMatches(password: string, passwordHash: string | null | undefined) {
  const ok = await bcrypt.compare(password, passwordHash ?? DUMMY_HASH);
  return Boolean(passwordHash) && ok;
}

// ---------- Brute-force guard ----------

const MAX_FAILURES = 8;
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; first: number }>();

/**
 * After 8 wrong passwords for one email within 15 minutes, that email is locked for the rest
 * of the window. The per-IP rate limit in app.ts covers attackers who rotate emails.
 * In-memory: resets on restart and is per process, which is fine for a single API instance.
 */
export const loginGuard = {
  check(email: string) {
    const entry = failures.get(email);
    if (!entry) return;
    if (Date.now() - entry.first > WINDOW_MS) {
      failures.delete(email);
      return;
    }
    if (entry.count >= MAX_FAILURES) {
      const minutes = Math.ceil((entry.first + WINDOW_MS - Date.now()) / 60000);
      throw new HttpError(429, "TOO_MANY_ATTEMPTS", `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or reset your password.`);
    }
  },
  fail(email: string) {
    const entry = failures.get(email);
    if (!entry || Date.now() - entry.first > WINDOW_MS) failures.set(email, { count: 1, first: Date.now() });
    else entry.count += 1;
    if (failures.size > 10_000) failures.delete(failures.keys().next().value!);
  },
  succeed(email: string) {
    failures.delete(email);
  },
};

// ---------- Reset and invite links ----------

const RESET_SECRET = () => `${env.JWT_REFRESH_SECRET}:password-reset`;

/** Fingerprint of the current hash: once the password changes, old links stop working. */
export function passwordFingerprint(passwordHash: string) {
  return crypto.createHash("sha256").update(passwordHash).digest("hex").slice(0, 24);
}

export function verifyResetToken(token: string) {
  try {
    return jwt.verify(token, RESET_SECRET(), { algorithms: ["HS256"] }) as jwt.JwtPayload;
  } catch {
    throw new HttpError(400, "INVALID_RESET_LINK", "This link is invalid or has expired");
  }
}

type LinkUser = { id: string; email: string; name: string | null; passwordHash: string };
export type LinkKind = "reset" | "invite";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/**
 * Emails a link where the person sets their own password. Reset links last 30 minutes,
 * invites 3 days. Without an email service the link is returned as `devLink`: always outside
 * production, and in production only when `forAdmin` is set (an admin asked for it, to send it
 * to the customer on WhatsApp). The public forgot-password route never passes `forAdmin`.
 */
export async function sendPasswordLink(user: LinkUser, kind: LinkKind, log: Request["log"], forAdmin = false) {
  const token = jwt.sign(
    { sub: user.id, fp: passwordFingerprint(user.passwordHash), kind },
    RESET_SECRET(),
    { expiresIn: kind === "invite" ? "3d" : "30m" },
  );
  const link = `${env.STOREFRONT_URL.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`;
  const name = escapeHtml(user.name ?? "there");
  const subject = kind === "invite" ? "Set up your password" : "Reset your password";
  const body = kind === "invite"
    ? `<p>Hi ${name},</p><p>An account has been created for you. Choose your password using the link below. It expires in 3 days.</p><p><a href="${link}">Set my password</a></p>`
    : `<p>Hi ${name},</p><p>Reset your password using the link below. It expires in 30 minutes.</p><p><a href="${link}">Reset password</a></p><p>If you did not ask for this, ignore this email.</p>`;

  if (env.RESEND_API_KEY) {
    try {
      await new Resend(env.RESEND_API_KEY).emails.send({ from: env.EMAIL_FROM, to: user.email, subject, html: body });
      return { emailed: true as const };
    } catch (error) {
      log.error({ err: error }, "Failed to send password email");
      return { emailed: false as const };
    }
  }
  if (env.NODE_ENV !== "production" || forAdmin) {
    log.info({ link }, `Password ${kind} link (RESEND_API_KEY not set)`);
    return { emailed: false as const, devLink: link };
  }
  log.error("RESEND_API_KEY is not set, so password emails cannot be sent");
  return { emailed: false as const };
}
