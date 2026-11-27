import crypto from "crypto";

export const SKU_PREFIX = "AP-";
export const SKU_MAX_LENGTH = 40;

const SKU_PATTERN = /^[A-Z0-9][A-Z0-9_-]*$/;

// Stable, human-readable SKU derived from a document id. Existing products
// without a stored SKU get the same value on every read, so the catalog never
// shows a changing identifier.
export function generateSku(seed?: unknown): string {
  const raw = seed === undefined || seed === null ? "" : String(seed);
  const cleaned = raw.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  const suffix =
    cleaned.length >= 8
      ? cleaned.slice(-8)
      : crypto.randomBytes(4).toString("hex").toUpperCase();
  return `${SKU_PREFIX}${suffix}`;
}

// Returns the normalised SKU, or null when the value is not a valid SKU.
// Empty strings are treated as invalid so callers can decide whether an empty
// value means "generate" (create) or "leave unchanged" (update).
export function normalizeSku(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const sku = value.trim().toUpperCase();
  if (sku.length === 0 || sku.length > SKU_MAX_LENGTH) return null;
  if (!SKU_PATTERN.test(sku)) return null;
  return sku;
}

export function displaySku(value: unknown, seed?: unknown): string {
  return normalizeSku(value) ?? generateSku(seed);
}
