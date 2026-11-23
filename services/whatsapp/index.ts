import { getEnv } from "../../config/env";
import { sendAuthKeyTemplate } from "../messaging/authkey";
import type { Env } from "../../config/env";

export type WaTemplate =
  | "order_placed"
  | "order_shipped"
  | "order_delivered"
  | "order_cancelled"
  | "payment_failed"
  | "refunded";

const TEMPLATE_ENV_KEY: Record<WaTemplate, keyof Env> = {
  order_placed: "AUTHKEY_WA_TEMPLATE_ORDER_PLACED",
  order_shipped: "AUTHKEY_WA_TEMPLATE_ORDER_SHIPPED",
  order_delivered: "AUTHKEY_WA_TEMPLATE_ORDER_DELIVERED",
  order_cancelled: "AUTHKEY_WA_TEMPLATE_ORDER_CANCELLED",
  payment_failed: "AUTHKEY_WA_TEMPLATE_PAYMENT_FAILED",
  refunded: "AUTHKEY_WA_TEMPLATE_REFUNDED",
};

export function toE164(raw: unknown, defaultCountry = "91"): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
    return null;
  }
  const cleaned = String(raw).replace(/[\s\-()[\]{}]/g, "");
  if (cleaned === "") return null;

  if (cleaned.startsWith("+")) {
    const digits = cleaned.slice(1);
    if (/^\d{8,15}$/.test(digits)) {
      return `+${digits}`;
    }
    return null;
  }

  if (!/^\d+$/.test(cleaned)) return null;

  if (cleaned.length === 10 && /^[6-9]/.test(cleaned)) {
    return `+${defaultCountry}${cleaned}`;
  }

  if (cleaned.length === 11 && cleaned.startsWith("0") && /^\d{10}$/.test(cleaned.slice(1))) {
    return `+${defaultCountry}${cleaned.slice(1)}`;
  }

  return null;
}

export async function sendWhatsApp(input: {
  to: string;
  template: WaTemplate;
  vars: Record<string, string>;
  idempotencyKey: string;
}): Promise<{ sent: boolean; skipped?: boolean; reason?: string }> {
  const env = getEnv();
  if (!env.AUTHKEY_API_KEY) {
    return { sent: false, skipped: true, reason: "whatsapp_not_configured" };
  }
  const templateId = env[TEMPLATE_ENV_KEY[input.template]] as string;
  if (!templateId) {
    return { sent: false, skipped: true, reason: "template_not_configured" };
  }
  const result = await sendAuthKeyTemplate(input.to, templateId, Object.values(input.vars) as unknown as string[]);
  if (result.ok) {
    return { sent: true };
  }
  return { sent: false, reason: "provider_error" };
}
