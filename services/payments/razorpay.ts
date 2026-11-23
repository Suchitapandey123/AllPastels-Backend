import crypto from "node:crypto";
import { getEnv } from "../../config/env";

export type RazorpayHttpResult = { status: number; json: unknown };
export type RazorpayHttpFn = (
  method: string,
  path: string,
  body?: unknown
) => Promise<RazorpayHttpResult | null>;

let httpOverride: RazorpayHttpFn | null = null;

export function setRazorpayHttpForTests(fn: RazorpayHttpFn | null): void {
  httpOverride = fn;
}

export function isRazorpayConfigured(): boolean {
  const env = getEnv();
  return Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

async function request(
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<RazorpayHttpResult> {
  if (httpOverride) {
    const overridden = await httpOverride(method, path, body);
    if (overridden !== null) return overridden;
  }
  const env = getEnv();
  const keyId = env.RAZORPAY_KEY_ID;
  const keySecret = env.RAZORPAY_KEY_SECRET;
  const headers: Record<string, string> = {};
  if (keyId && keySecret) {
    headers.Authorization =
      "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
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

export async function createRazorpayOrder(
  orderNumber: string,
  amountMinor: number
): Promise<{ id: string }> {
  const res = await request("POST", "/orders", {
    amount: amountMinor,
    currency: "INR",
    receipt: orderNumber,
    notes: { orderNumber },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error("RAZORPAY_ERROR");
  }
  const data = res.json as { id?: unknown };
  if (!data || typeof data.id !== "string") {
    throw new Error("RAZORPAY_ERROR");
  }
  return { id: data.id };
}

export async function fetchRazorpayPayment(paymentId: string): Promise<{
  id: string;
  orderId: string;
  status: string;
  amountMinor: number;
  currency: string;
}> {
  const res = await request("GET", `/payments/${encodeURIComponent(paymentId)}`);
  if (res.status < 200 || res.status >= 300) {
    throw new Error("RAZORPAY_ERROR");
  }
  const data = res.json as {
    id?: unknown;
    order_id?: unknown;
    status?: unknown;
    amount?: unknown;
    currency?: unknown;
  };
  if (
    typeof data.id !== "string" ||
    typeof data.order_id !== "string" ||
    typeof data.status !== "string" ||
    typeof data.amount !== "number" ||
    typeof data.currency !== "string"
  ) {
    throw new Error("RAZORPAY_ERROR");
  }
  return {
    id: data.id,
    orderId: data.order_id,
    status: data.status,
    amountMinor: data.amount,
    currency: data.currency,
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

export function verifyCheckoutSignature(
  orderId: unknown,
  paymentId: unknown,
  signature: unknown
): boolean {
  if (
    typeof orderId !== "string" ||
    typeof paymentId !== "string" ||
    typeof signature !== "string"
  ) {
    return false;
  }
  const secret = getEnv().RAZORPAY_KEY_SECRET;
  if (!secret) return false;
  let expected: string;
  try {
    expected = crypto
      .createHmac("sha256", secret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
  } catch {
    return false;
  }
  return safeEqualHex(expected, signature);
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: unknown
): boolean {
  let body = rawBody;
  if (!(body instanceof Buffer)) {
    if (typeof body === "string") {
      body = Buffer.from(body);
    } else {
      return false;
    }
  }
  if (typeof signature !== "string") return false;
  const secret = getEnv().RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return false;
  try {
    const expected = crypto.createHmac("sha256", secret).update(body).digest("hex");
    return safeEqualHex(expected, signature);
  } catch {
    return false;
  }
}
