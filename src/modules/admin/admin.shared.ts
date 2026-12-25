/** Helpers shared by the admin route modules. */


/**
 * Zod keeps `.default()` values inside `.partial()`, so a PATCH that omits `status` would
 * reset it to DRAFT. Keep only the fields the client actually sent.
 */
export function onlySent<T extends Record<string, unknown>>(parsed: T, body: unknown): Partial<T> {
  const sent = body && typeof body === "object" ? new Set(Object.keys(body)) : new Set<string>();
  return Object.fromEntries(Object.entries(parsed).filter(([key]) => sent.has(key))) as Partial<T>;
}
