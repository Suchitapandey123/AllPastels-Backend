import crypto from "crypto";
import { getEnv } from "../config/env";

export const ORDER_LOOKUP_TTL_SECONDS = 30 * 24 * 60 * 60;

export const ORDER_LOOKUP_TOKEN_RE = /^\d{9,11}\.[A-Za-z0-9_-]{43}$/;

function lookupKey(): Buffer | null {
  try {
    const secret = getEnv().JWT_SECRET;
    if (!secret) return null;
    return crypto.createHmac("sha256", secret).update("allpastels-order-lookup-v1").digest();
  } catch {
    return null;
  }
}

export function signOrderLookup(
  orderNumber: string,
  customerEmail: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): string | null {
  const key = lookupKey();
  if (!key) return null;
  const normalizedEmail = customerEmail.trim().toLowerCase();
  const exp = nowSec + ORDER_LOOKUP_TTL_SECONDS;
  const mac = crypto
    .createHmac("sha256", key)
    .update(`${orderNumber}|${normalizedEmail}|${exp}`)
    .digest("base64url");
  return `${exp}.${mac}`;
}

export function verifyOrderLookup(
  token: unknown,
  orderNumber: string,
  customerEmail: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  try {
    if (typeof token !== "string") return false;
    if (!ORDER_LOOKUP_TOKEN_RE.test(token)) return false;
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const expStr = parts[0];
    const macStr = parts[1];
    if (expStr === undefined || macStr === undefined) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || !Number.isInteger(exp)) return false;
    if (exp <= nowSec) return false;

    const key = lookupKey();
    if (!key) return false;

    const normalizedEmail = customerEmail.trim().toLowerCase();
    const recomputed = crypto
      .createHmac("sha256", key)
      .update(`${orderNumber}|${normalizedEmail}|${exp}`)
      .digest("base64url");

    const providedBuf = Buffer.from(macStr, "utf8");
    const recomputedBuf = Buffer.from(recomputed, "utf8");
    if (providedBuf.length !== recomputedBuf.length) return false;
    return crypto.timingSafeEqual(providedBuf, recomputedBuf);
  } catch {
    return false;
  }
}
