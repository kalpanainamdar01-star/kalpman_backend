import { z } from "zod";
import { prisma } from "../../config/database.js";

/**
 * Every business rule and piece of store information lives in the `settings` table and is
 * edited from Admin › Settings. These defaults apply only until the admin saves a value.
 *
 * Keys starting with "store." or "checkout." are public (the storefront shows them).
 */
export const settingDefinitions = {
  "store.name": { schema: z.string().trim().min(1).max(120), default: "Kalpaman Fashion", label: "Store name" },
  "store.legalName": { schema: z.string().trim().max(160), default: "Kalpaman Fashion Private Limited", label: "Registered company name (printed on invoices)" },
  "store.gstin": { schema: z.union([z.literal(""), z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "GSTIN must be 15 characters, like 01ABCDE1234F1Z5")]), default: "", label: "GSTIN (printed on invoices)" },
  "store.state": { schema: z.string().trim().max(60), default: "Jammu and Kashmir", label: "State of registration (same-state orders get CGST + SGST, others IGST)" },
  "store.tagline": { schema: z.string().trim().max(200), default: "Manufacturer and Wholesaler of Sarees and Ladies Dresses", label: "Tagline" },
  "store.logoUrl": { schema: z.union([z.literal(""), z.url({ protocol: /^https?$/ })]), default: "", label: "Logo image URL" },
  "store.supportEmail": { schema: z.union([z.literal(""), z.email()]), default: "", label: "Support email" },
  "store.supportPhone": { schema: z.string().trim().max(20), default: "", label: "Support phone" },
  "store.whatsapp": { schema: z.string().trim().max(20), default: "", label: "WhatsApp number" },
  "store.address": { schema: z.string().trim().max(500), default: "", label: "Store address" },
  "store.hours": { schema: z.string().trim().max(200), default: "", label: "Opening hours (shown on the contact page)" },
  "store.mapUrl": { schema: z.union([z.literal(""), z.url({ protocol: /^https?$/ })]), default: "", label: "Google Maps link for directions (optional; the address is used if empty)" },
  "store.announcement": { schema: z.string().trim().max(200), default: "", label: "Top announcement bar text" },
  "store.instagramUrl": { schema: z.union([z.literal(""), z.url()]), default: "", label: "Instagram URL" },
  "store.facebookUrl": { schema: z.union([z.literal(""), z.url()]), default: "", label: "Facebook URL" },
  "store.seoTitle": { schema: z.string().trim().max(70), default: "", label: "Homepage SEO title (shown in Google, up to 70 characters)" },
  "store.seoDescription": { schema: z.string().trim().max(170), default: "", label: "Homepage SEO description (up to 170 characters)" },
  "store.returnWindowDays": { schema: z.coerce.number().int().min(0).max(90), default: 7, label: "Return window (days after delivery)" },
  "checkout.taxPercent": { schema: z.coerce.number().min(0).max(28), default: 5, label: "GST added at checkout (%)" },
  "checkout.shippingFeePaise": { schema: z.coerce.number().int().min(0).max(1_000_000), default: 9900, label: "Shipping fee (paise)" },
  "checkout.freeShippingAbovePaise": { schema: z.coerce.number().int().min(0).max(100_000_000), default: 199900, label: "Free shipping from (paise, 0 = never)" },
  "checkout.codEnabled": { schema: z.boolean(), default: true, label: "Cash on delivery enabled" },
  "checkout.codFeePaise": { schema: z.coerce.number().int().min(0).max(1_000_000), default: 4900, label: "COD fee (paise)" },
  "checkout.codMaxOrderPaise": { schema: z.coerce.number().int().min(0).max(100_000_000), default: 0, label: "COD max order value (paise, 0 = no limit)" },
  "checkout.onlinePaymentEnabled": { schema: z.boolean(), default: true, label: "Online payment (Razorpay) enabled" },
  "checkout.minOrderPaise": { schema: z.coerce.number().int().min(0).max(100_000_000), default: 0, label: "Minimum order value (paise)" },
} as const;

type Definitions = typeof settingDefinitions;
export type SettingKey = keyof Definitions;
export type StoreSettings = { [K in SettingKey]: z.output<Definitions[K]["schema"]> | Definitions[K]["default"] };

export function isKnownSetting(key: string): key is SettingKey {
  return Object.hasOwn(settingDefinitions, key);
}

export function isPublicSettingKey(key: string) {
  return key.startsWith("store.") || key.startsWith("checkout.");
}

/** Validate a value for a known key; unknown keys pass through (free-form admin settings). */
export function validateSetting(key: string, value: unknown) {
  if (!isKnownSetting(key)) return value;
  return settingDefinitions[key].schema.parse(value);
}

let cache: { at: number; value: StoreSettings } | null = null;
const CACHE_MS = 30_000;

export function invalidateStoreSettings() {
  cache = null;
}

/** All known settings, merged over defaults. Cached briefly; invalidated on admin save. */
export async function getStoreSettings(): Promise<StoreSettings> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const rows = await prisma.setting.findMany({ where: { key: { in: Object.keys(settingDefinitions) } } });
  const stored = new Map(rows.map((row) => [row.key, row.value]));
  const value = {} as Record<string, unknown>;
  for (const [key, definition] of Object.entries(settingDefinitions)) {
    const parsed = definition.schema.safeParse(stored.get(key));
    value[key] = stored.has(key) && parsed.success ? parsed.data : definition.default;
  }
  cache = { at: Date.now(), value: value as StoreSettings };
  return cache.value;
}
