import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { HttpError } from "../utils/http-error.js";

export const notFoundHandler: RequestHandler = (request, _response, next) => {
  next(new HttpError(404, "NOT_FOUND", `Route not found: ${request.method} ${request.path}`));
};

export const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
  if (error instanceof ZodError) {
    response.status(422).json({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid request data",
        details: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
    return;
  }

  if (error instanceof HttpError) {
    response.status(error.status).json({
      success: false,
      error: { code: error.code, message: error.message },
    });
    return;
  }

  // Body-parser errors (malformed JSON, payload too large) carry a client status code.
  if (typeof error === "object" && error !== null && "type" in error && "status" in error &&
      typeof error.status === "number" && error.status >= 400 && error.status < 500) {
    response.status(error.status).json({
      success: false,
      error: {
        code: error.status === 413 ? "PAYLOAD_TOO_LARGE" : "BAD_REQUEST",
        message: error.status === 413 ? "Request body is too large" : "Request body could not be parsed",
      },
    });
    return;
  }

  const errorCode =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;

  // Prisma request errors that are the client's fault, not the server's.
  const prismaClientErrors: Record<string, [number, string, string]> = {
    P2002: [409, "ALREADY_EXISTS", "A record with these unique details already exists"],
    P2003: [409, "RELATED_RECORD_CONSTRAINT", "The referenced record does not exist or is still in use"],
    P2025: [404, "NOT_FOUND", "Record not found"],
  };
  const prismaError = prismaClientErrors[String(errorCode)];
  if (prismaError) {
    response.status(prismaError[0]).json({
      success: false,
      error: { code: prismaError[1], message: prismaError[2] },
    });
    return;
  }

  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "P1001"].includes(String(errorCode))) {
    request.log.error({ err: error }, "Database connection failed");
    response.status(503).json({
      success: false,
      error: { code: "SERVICE_UNAVAILABLE", message: "Database unavailable" },
    });
    return;
  }

  request.log.error({ err: error }, "Unhandled API error");
  response.status(500).json({
    success: false,
    error: { code: "INTERNAL_SERVER_ERROR", message: "An unexpected error occurred" },
  });
};
