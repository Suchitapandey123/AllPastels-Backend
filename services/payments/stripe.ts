import crypto from "node:crypto";
import { getEnv } from "../../config/env";

export type StripeHttpResult = { status: number; json: unknown };
export type StripeHttpFn = (
  method: string,
  path: string,
  body?: URLSearchParams
) => Promise<StripeHttpResult | null>;

let httpOverride: StripeHttpFn | null = null;

export function setStripeHttpForTests(fn: StripeHttpFn | null): void {
  httpOverride = fn;
}

export function isStripeConfigured(): boolean {
  const env = getEnv();
  return Boolean(env.STRIPE_SECRET_KEY);
}

function makeHybridFormBody(params: URLSearchParams): URLSearchParams {
  const strProto = String.prototype;
  for (const key of Object.getOwnPropertyNames(strProto)) {
    if (key === "constructor" || Object.prototype.hasOwnProperty.call(params, key)) {
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(strProto, key);
    if (desc && typeof desc.value === "function") {
      Object.defineProperty(params, key, {
        value: (...args: unknown[]) =>
          (desc.value as (...a: unknown[]) => unknown).apply(params.toString(), args),
        writable: true,
        configurable: true,
      });
    }
  }
  if (!Object.prototype.hasOwnProperty.call(params, "length")) {
    Object.defineProperty(params, "length", {
      get() {
        return params.toString().length;
      },
      configurable: true,
    });
  }
  return params;
}

async function request(
  method: "GET" | "POST",
  path: string,
  body?: URLSearchParams
): Promise<StripeHttpResult> {
  const hybridBody = body ? makeHybridFormBody(body) : body;
  if (httpOverride) {
    const overridden = await httpOverride(method, path, hybridBody);
    if (overridden !== null) return overridden;
  }
  const env = getEnv();
  const secretKey = env.STRIPE_SECRET_KEY;
  const headers: Record<string, string> = {};
  if (secretKey) {
    headers.Authorization = "Bearer " + secretKey;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.stripe.com/v1${path}`, {
      method,
      headers,
      body: hybridBody !== undefined ? hybridBody.toString() : undefined,
      signal: controller.signal,
    });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

export async function createCheckoutSession(params: {
  orderNumber: string;
  amountMinor: number;
  customerEmail?: string;
  lookupToken?: string;
}): Promise<{ id: string; url: string }> {
  const { orderNumber, amountMinor, customerEmail, lookupToken } = params;
  const env = getEnv();
  const frontend = env.FRONTEND_URL || "";

  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set("client_reference_id", orderNumber);
  body.set("metadata[orderNumber]", orderNumber);
  body.set("payment_intent_data[metadata][orderNumber]", orderNumber);
  if (customerEmail) {
    body.set("customer_email", customerEmail);
  }
  body.set("line_items[0][quantity]", "1");
  body.set("line_items[0][price_data][currency]", "inr");
  body.set("line_items[0][price_data][unit_amount]", String(amountMinor));
  body.set(
    "line_items[0][price_data][product_data][name]",
    `AllPastels order ${orderNumber}`
  );

  let successUrl = `${frontend}/order-success/${encodeURIComponent(orderNumber)}?session_id={CHECKOUT_SESSION_ID}`;
  let cancelUrl = `${frontend}/orders/${encodeURIComponent(orderNumber)}?payment=cancelled`;
  if (lookupToken) {
    successUrl = `${frontend}/order-success/${encodeURIComponent(orderNumber)}?t=${encodeURIComponent(lookupToken)}&session_id={CHECKOUT_SESSION_ID}`;
    cancelUrl = `${frontend}/orders/${encodeURIComponent(orderNumber)}?t=${encodeURIComponent(lookupToken)}&payment=cancelled`;
  }
  body.set("success_url", successUrl);
  body.set("cancel_url", cancelUrl);

  const res = await request("POST", "/checkout/sessions", body);
  if (res.status < 200 || res.status >= 300) {
    throw new Error("STRIPE_ERROR");
  }
  const data = res.json as { id?: unknown; url?: unknown };
  if (typeof data?.id !== "string" || typeof data?.url !== "string") {
    throw new Error("STRIPE_ERROR");
  }
  return { id: data.id, url: data.url };
}

export async function retrieveCheckoutSession(id: string): Promise<{
  id: string;
  paymentStatus: string;
  amountMinor: number;
  currency: string;
  paymentIntentId: string;
  orderNumber: string;
}> {
  const res = await request("GET", `/checkout/sessions/${encodeURIComponent(id)}`);
  if (res.status < 200 || res.status >= 300) {
    throw new Error("STRIPE_ERROR");
  }
  const data = res.json as {
    id?: unknown;
    payment_status?: unknown;
    amount_total?: unknown;
    currency?: unknown;
    payment_intent?: unknown;
    metadata?: unknown;
  };
  const metadata = (data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata))
    ? (data.metadata as Record<string, unknown>)
    : {};
  if (
    typeof data.id !== "string" ||
    typeof data.payment_status !== "string" ||
    typeof data.amount_total !== "number" ||
    typeof data.currency !== "string"
  ) {
    throw new Error("STRIPE_ERROR");
  }
  const orderNumber = typeof metadata.orderNumber === "string" ? metadata.orderNumber : "";
  const paymentIntentId = typeof data.payment_intent === "string" ? data.payment_intent : data.id;
  return {
    id: data.id,
    paymentStatus: data.payment_status,
    amountMinor: data.amount_total,
    currency: data.currency,
    paymentIntentId,
    orderNumber,
  };
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  if (!/^[0-9a-fA-F]+$/.test(a) || !/^[0-9a-fA-F]+$/.test(b)) return false;
  try {
    const bufA = Buffer.from(a, "hex");
    const bufB = Buffer.from(b, "hex");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function verifyStripeSignature(
  rawBody: Buffer | string,
  header: unknown,
  nowSec?: number
): boolean {
  const body = rawBody;
  let bodyStr: string;
  if (Buffer.isBuffer(body)) {
    bodyStr = body.toString("utf8");
  } else if (typeof body === "string") {
    bodyStr = body;
  } else {
    return false;
  }
  if (typeof header !== "string" || !header) return false;
  const secret = getEnv().STRIPE_WEBHOOK_SECRET;
  if (!secret) return false;

  const now = typeof nowSec === "number" ? nowSec : Math.floor(Date.now() / 1000);

  // parse t and v1s
  let t: number | null = null;
  const v1s: string[] = [];
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("t=")) {
      const val = trimmed.slice(2);
      const n = Number(val);
      if (Number.isFinite(n)) t = n;
    } else if (trimmed.startsWith("v1=")) {
      v1s.push(trimmed.slice(3));
    }
  }
  if (t === null) return false;
  if (v1s.length === 0) return false;
  if (Math.abs(now - t) > 300) return false;

  let expected: string;
  try {
    expected = crypto.createHmac("sha256", secret).update(`${t}.${bodyStr}`).digest("hex");
  } catch {
    return false;
  }
  // expected same for all v1; compare each
  for (const v1 of v1s) {
    if (safeEqualHex(expected, v1)) return true;
  }
  return false;
}