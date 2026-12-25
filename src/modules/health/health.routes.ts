import { Router } from "express";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";

export const healthRouter = Router();

healthRouter.get("/health", (_request, response) => {
  sendSuccess(response, { status: "ok" });
});

healthRouter.get("/ready", async (request, response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    request.log.error({ err: error }, "Database readiness check failed");
    response.status(503).json({
      success: false,
      error: { code: "SERVICE_UNAVAILABLE", message: "Database unavailable" },
    });
    return;
  }
  sendSuccess(response, { status: "ready", database: "connected" });
});
