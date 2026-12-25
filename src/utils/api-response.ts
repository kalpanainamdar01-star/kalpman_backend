import type { Response } from "express";

export function sendSuccess<T>(
  response: Response,
  data: T,
  options: { status?: number; message?: string; meta?: Record<string, unknown> } = {},
): void {
  response.status(options.status ?? 200).json({
    success: true,
    message: options.message ?? "Data fetched successfully",
    data,
    ...(options.meta ? { meta: options.meta } : {}),
  });
}
