import "dotenv/config";
import { z } from "zod";

const DEV_ACCESS_SECRET = "development-access-secret-change-me";
const DEV_REFRESH_SECRET = "development-refresh-secret-change-me";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  // Number of reverse proxies in front of the API (Render, Railway, Nginx, Cloudflare...).
  // Rate limiting needs it to see the real client IP instead of the proxy's.
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  JWT_ACCESS_SECRET: z.string().default(DEV_ACCESS_SECRET),
  JWT_REFRESH_SECRET: z.string().default(DEV_REFRESH_SECRET),
  JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
  JWT_REFRESH_EXPIRES_IN: z.string().default("30d"),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  SHIPROCKET_EMAIL: z.string().email().optional(),
  SHIPROCKET_PASSWORD: z.string().optional(),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  // Transactional email (password reset). Without a key, reset links are only logged (dev).
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default("Kalpaman Fashion <onboarding@resend.dev>"),
  // Public URL of the customer storefront, used to build links in emails.
  STOREFRONT_URL: z.url().default("http://localhost:3005"),
  // Shared with the storefront server so it can pass the shopper's IP for rate limiting.
  INTERNAL_PROXY_SECRET: z.string().min(32).optional().or(z.literal("").transform(() => undefined)),
}).superRefine((value, context) => {
  if (value.NODE_ENV !== "production") return;
  // Refuse to boot production with guessable token secrets: anyone who knows the default
  // could forge an admin access token.
  for (const key of ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"] as const) {
    const secret = value[key];
    if (secret === DEV_ACCESS_SECRET || secret === DEV_REFRESH_SECRET ||
        secret.startsWith("replace-with") || secret.length < 32) {
      context.addIssue({ code: "custom", path: [key], message: "must be a random secret of at least 32 characters in production" });
    }
  }
  if (value.JWT_ACCESS_SECRET === value.JWT_REFRESH_SECRET) {
    context.addIssue({ code: "custom", path: ["JWT_REFRESH_SECRET"], message: "must differ from JWT_ACCESS_SECRET" });
  }
  if (value.CORS_ORIGIN.split(",").some((origin) => ["*", ""].includes(origin.trim()))) {
    context.addIssue({ code: "custom", path: ["CORS_ORIGIN"], message: "must list explicit origins in production" });
  }
  if (value.RAZORPAY_KEY_ID && !value.RAZORPAY_WEBHOOK_SECRET) {
    context.addIssue({ code: "custom", path: ["RAZORPAY_WEBHOOK_SECRET"], message: "is required when Razorpay is enabled in production" });
  }
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const details = parsedEnv.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = parsedEnv.data;
export const corsOrigins = env.CORS_ORIGIN.split(",").map((origin) => origin.trim().replace(/\/+$/, ""));
