/** Store settings (validated, cached, public keys exposed to the storefront). */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";
import { Prisma } from "../../../generated/prisma/client.js";
import { requireAdminManager } from "../../middleware/auth.js";
import {
  getStoreSettings, invalidateStoreSettings, isPublicSettingKey, settingDefinitions, validateSetting,
} from "../settings/store-settings.js";

export const adminSettingsRouter = Router();

adminSettingsRouter.get("/admin/settings", requireAdminManager, async (_request, response) => {
  const settings = await prisma.setting.findMany({ orderBy: { key: "asc" } });
  sendSuccess(response, settings);
});

/** Field definitions + current values, so the admin form is generated, not hand-coded. */
adminSettingsRouter.get("/admin/settings/schema", requireAdminManager, async (_request, response) => {
  const current = await getStoreSettings();
  sendSuccess(response, Object.entries(settingDefinitions).map(([key, definition]) => ({
    key,
    label: definition.label,
    group: key.split(".")[0],
    type: typeof definition.default === "boolean" ? "boolean"
      : typeof definition.default === "number" ? (key.endsWith("Paise") ? "money" : "number") : "text",
    default: definition.default,
    value: current[key as keyof typeof current],
  })));
});

const settingValueSchema = z.json();
adminSettingsRouter.patch("/admin/settings", requireAdminManager, async (request, response) => {
  const input = z.object({
    settings: z.record(
      z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
      settingValueSchema,
    ).refine((settings) => Object.keys(settings).length > 0 && Object.keys(settings).length <= 100, {
      message: "Provide between 1 and 100 setting values",
    }),
  }).parse(request.body);
  const settings = await prisma.$transaction(async (transaction) => {
    const updated = [];
    for (const [key, rawValue] of Object.entries(input.settings)) {
      let value: unknown;
      try {
        value = validateSetting(key, rawValue);
      } catch {
        throw new HttpError(422, "INVALID_SETTING", `Invalid value for "${key}"`);
      }
      const isPublic = isPublicSettingKey(key);
      updated.push(await transaction.setting.upsert({
        where: { key },
        create: { key, isPublic, value: value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue },
        update: { isPublic, value: value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue },
      }));
    }
    return updated;
  });
  invalidateStoreSettings();
  sendSuccess(response, settings, { message: "Settings updated successfully" });
});
