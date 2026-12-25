import cors from "cors";
import express from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import crypto from "node:crypto";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { corsOrigins, env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { razorpayWebhook } from "./modules/checkout/payment.service.js";
import { apiRouter } from "./routes/index.js";

const app = express();

app.disable("x-powered-by");
// Behind a hosting proxy, trust exactly that many hops so req.ip is the real client.
if (env.TRUST_PROXY > 0) app.set("trust proxy", env.TRUST_PROXY);
app.use(helmet());
app.use(cors({
  origin: corsOrigins,
  methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
  maxAge: 600,
}));
app.use(
  pinoHttp({
    redact: ["req.headers.authorization", "req.headers.cookie", "req.body.password"],
    level: env.NODE_ENV === "production" ? "info" : "debug",
  }),
);

// Razorpay signs the exact raw bytes, so this route must be registered before express.json().
app.post("/api/v1/payments/webhook", express.raw({ type: "application/json", limit: "1mb" }), razorpayWebhook);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));

/**
 * The storefront server calls this API on behalf of shoppers, so every request would come
 * from one IP and share one rate limit. It sends the shopper's IP in X-Client-IP together
 * with a shared secret; the header is trusted only when the secret matches.
 */
const proxySecret = env.INTERNAL_PROXY_SECRET ? Buffer.from(env.INTERNAL_PROXY_SECRET) : null;
function clientIp(request: express.Request) {
  const sent = request.get("x-proxy-secret");
  const ip = request.get("x-client-ip");
  if (proxySecret && sent && ip && ip.length <= 64) {
    const candidate = Buffer.from(sent);
    if (candidate.length === proxySecret.length && crypto.timingSafeEqual(candidate, proxySecret)) return ip;
  }
  return request.ip ?? "unknown";
}
const rateLimitDefaults = {
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (request: express.Request) => ipKeyGenerator(clientIp(request)),
} as const;
// Slow down password guessing: only failed attempts count.
const loginLimiter = rateLimit({
  ...rateLimitDefaults,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  message: { success: false, error: { code: "TOO_MANY_ATTEMPTS", message: "Too many login attempts. Try again in 15 minutes." } },
});
const signupLimiter = rateLimit({
  ...rateLimitDefaults,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  message: { success: false, error: { code: "TOO_MANY_REQUESTS", message: "Too many accounts created. Try again later." } },
});
app.use(["/api/v1/auth/login", "/api/v1/admin/auth/login"], loginLimiter);
app.use(["/api/v1/auth/register", "/api/v1/contact"], signupLimiter);

app.use(
  "/api/v1",
  rateLimit({
    ...rateLimitDefaults,
    windowMs: 15 * 60 * 1000,
    limit: 300,
    message: { success: false, error: { code: "TOO_MANY_REQUESTS", message: "Too many requests. Slow down and try again." } },
  }),
  apiRouter,
);
app.use(notFoundHandler);
app.use(errorHandler);

export { app };
