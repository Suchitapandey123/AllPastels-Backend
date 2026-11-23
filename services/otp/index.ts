import crypto from "node:crypto";
import { getEnv } from "../../config/env";
import { sendAuthKeyTemplate } from "../messaging/authkey";

export type OtpDeliveryResult = { ok: boolean; channel: "whatsapp" | "console" };

export type OtpDeliveryFn = (
  e164: string,
  code: string
) => Promise<OtpDeliveryResult | boolean>;

let override: OtpDeliveryFn | null = null;

export function setOtpDeliveryForTests(fn: OtpDeliveryFn | null): void {
  override = fn;
}

function normalizeDelivery(r: unknown): OtpDeliveryResult {
  if (typeof r === "boolean") {
    return { ok: r, channel: r ? "whatsapp" : "whatsapp" };
  }
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    const ok = o.ok === true;
    const channel = o.channel === "console" ? "console" : "whatsapp";
    return { ok, channel };
  }
  return { ok: false, channel: "whatsapp" };
}

function otpKey(): Buffer {
  const secret = getEnv().OTP_HMAC_SECRET;
  if (secret) {
    return Buffer.from(secret, "utf8");
  }
  const jwtSecret = getEnv().JWT_SECRET || "";
  return crypto.createHmac("sha256", jwtSecret).update("allpastels-otp-v1").digest();
}

export function hashOtp(e164: string, code: string): string {
  return crypto.createHmac("sha256", otpKey()).update(`${e164}|${code}`).digest("hex");
}

export async function deliverOtp(e164: string, code: string): Promise<OtpDeliveryResult> {
  if (override) {
    try {
      const r = await override(e164, code);
      return normalizeDelivery(r);
    } catch {
      return { ok: false, channel: "whatsapp" };
    }
  }

  const env = getEnv();
  const apiKey = env.AUTHKEY_API_KEY;
  const templateId = env.AUTHKEY_OTP_TEMPLATE_ID;

  if (apiKey && templateId) {
    const res = await sendAuthKeyTemplate(e164, templateId, [code]);
    return { ok: res.ok, channel: "whatsapp" };
  }

  if (env.NODE_ENV !== "production") {
    const masked = maskPhone(e164);
    console.info(`[otp] dev mode: code for ${masked} not sent (no AuthKey keys)`);
    return { ok: true, channel: "console" };
  }

  return { ok: false, channel: "whatsapp" };
}

function maskPhone(e164: string): string {
  const digits = e164.replace(/\D/g, "");
  const last4 = digits.slice(-4);
  // keep leading + and country code? Spec example "+91******3210"
  // Build: keep first 3 chars? Example "+91" then stars then last4.
  const prefix = e164.startsWith("+") ? e164.slice(0, 3) : e164.slice(0, 2);
  return `${prefix}${"*".repeat(Math.max(0, e164.length - prefix.length - last4.length))}${last4}`;
}
