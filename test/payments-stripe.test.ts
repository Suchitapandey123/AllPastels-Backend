import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import crypto from "node:crypto";
import { connect, disconnect, api, seedProduct, validAddress, Order } from "./helpers";
import { setStripeHttpForTests } from "../services/payments/stripe";
import { toMinor } from "../services/payments/config";

if (!process.env.PROXY_SHARED_SECRET) process.env.PROXY_SHARED_SECRET = "test_proxy_secret_0123456789abcdef0123";
let ipCounter = 1;
function nextIp(): Record<string, string> {
  return { "X-Proxy-Secret": process.env.PROXY_SHARED_SECRET as string, "X-Forwarded-For": `10.40.0.${ipCounter++}` };
}

let base = "";
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.STRIPE_SECRET_KEY = "sk_test_stripe";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_stripe";
  process.env.PAYMENT_PROVIDER = "stripe";
  process.env.PAYMENTS_ENABLED = "razorpay,stripe";
  process.env.FRONTEND_URL = "http://localhost:3000";
  setStripeHttpForTests(null);
});

afterEach(() => {
  setStripeHttpForTests(null);
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

test("setup: connect to test database", { concurrency: false }, async () => {
  base = await connect();
});

// ---------- (a) start ----------
test("start: stripe order -> 200 url; form body has unit_amount, currency, metadata, success_url placeholder", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripestarter@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  assert.equal(created.status, 201);
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  let lastBody: unknown = null;
  setStripeHttpForTests(async (method, path, body) => {
    if (method === "POST" && path === "/checkout/sessions") {
      lastBody = body;
      return { status: 200, json: { id: "cs_test_start", url: "https://checkout.stripe.com/pay/cs_test_start" } };
    }
    return { status: 404, json: {} };
  });

  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.provider, "stripe");
  assert.equal(res.body.data.url, "https://checkout.stripe.com/pay/cs_test_start");
  assert.equal(res.body.data.orderNumber, orderNumber);

  const params = lastBody instanceof URLSearchParams
    ? lastBody
    : new URLSearchParams(String(lastBody ?? ""));
  assert.equal(params.get("line_items[0][price_data][unit_amount]"), String(toMinor(total)));
  assert.equal(params.get("line_items[0][price_data][currency]"), "inr");
  assert.equal(params.get("metadata[orderNumber]"), orderNumber);
  assert.match(params.get("success_url") ?? "", /{CHECKOUT_SESSION_ID}/);

  const saved = await Order.findOne({ orderNumber });
  assert.equal((saved as any).providerOrderId, "cs_test_start");
});

test("start: not configured -> 503", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripencfg@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  delete process.env.STRIPE_SECRET_KEY;
  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 503);
});

// ---------- (b) confirm ----------
test("confirm: paid session for this order -> 200, order paid+confirmed", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripeconfirm@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  const sessionId = "cs_confirm_paid";
  setStripeHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/checkout/sessions/${sessionId}`) {
      return {
        status: 200,
        json: {
          id: sessionId,
          payment_status: "paid",
          amount_total: toMinor(total),
          currency: "inr",
          payment_intent: "pi_confirm",
          metadata: { orderNumber },
        },
      };
    }
    return { status: 404, json: {} };
  });

  const res = await api("POST", "/api/payments/stripe/confirm", {
    body: { orderNumber, sessionId, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");
  assert.equal((fresh as any).status, "confirmed");
});

test("confirm: session metadata differs -> 400", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripemeta@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;

  const sessionId = "cs_meta_diff";
  setStripeHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/checkout/sessions/${sessionId}`) {
      return {
        status: 200,
        json: {
          id: sessionId,
          payment_status: "paid",
          amount_total: toMinor(created.body.data.total),
          currency: "inr",
          payment_intent: "pi_meta",
          metadata: { orderNumber: "AP-99999" },
        },
      };
    }
    return { status: 404, json: {} };
  });

  const res = await api("POST", "/api/payments/stripe/confirm", {
    body: { orderNumber, sessionId, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 400);
});

test("confirm: paid but amount differs -> 409", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripeamt@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  const sessionId = "cs_amt_diff";
  setStripeHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/checkout/sessions/${sessionId}`) {
      return {
        status: 200,
        json: {
          id: sessionId,
          payment_status: "paid",
          amount_total: toMinor(total) + 1,
          currency: "inr",
          payment_intent: "pi_amt",
          metadata: { orderNumber },
        },
      };
    }
    return { status: 404, json: {} };
  });

  const res = await api("POST", "/api/payments/stripe/confirm", {
    body: { orderNumber, sessionId, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 409);
  const fresh = await Order.findOne({ orderNumber });
  assert.notEqual((fresh as any).paymentStatus, "paid");
});

test("confirm: unpaid -> 202 pending", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripeunpaid@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  const sessionId = "cs_unpaid";
  setStripeHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/checkout/sessions/${sessionId}`) {
      return {
        status: 200,
        json: {
          id: sessionId,
          payment_status: "unpaid",
          amount_total: toMinor(total),
          currency: "inr",
          payment_intent: "pi_unpaid",
          metadata: { orderNumber },
        },
      };
    }
    return { status: 404, json: {} };
  });

  const res = await api("POST", "/api/payments/stripe/confirm", {
    body: { orderNumber, sessionId, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 202);
  assert.equal(res.body.pending, true);
});

// ---------- (c) webhook ----------
function signStripe(raw: string, tSec: number, secret: string): string {
  const hmac = crypto.createHmac("sha256", secret).update(`${tSec}.${raw}`).digest("hex");
  return `t=${tSec},v1=${hmac}`;
}

async function postStripeWebhook(bodyObj: unknown, tSec?: number, sigOverride?: string) {
  const raw = JSON.stringify(bodyObj);
  const now = Math.floor(Date.now() / 1000);
  const t = typeof tSec === "number" ? tSec : now;
  const sig = sigOverride ?? signStripe(raw, t, process.env.STRIPE_WEBHOOK_SECRET as string);
  const res = await fetch(`${base}/api/payments/stripe/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": sig,
    },
    body: raw,
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body: json };
}

test("webhook: valid completed+paid -> 200 and order paid", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripewh@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-stripe-wh-${Date.now()}`;
  const body = {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_wh_1",
        payment_status: "paid",
        amount_total: toMinor(total),
        currency: "inr",
        payment_intent: "pi_wh_1",
        metadata: { orderNumber },
      },
    },
  };
  const res = await postStripeWebhook(body);
  assert.equal(res.status, 200);
  const fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");
  assert.equal((fresh as any).status, "confirmed");
});

test("webhook: duplicate event id -> processed once", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripewhdup@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-stripe-whdup-${Date.now()}`;
  const body = {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_whdup",
        payment_status: "paid",
        amount_total: toMinor(total),
        currency: "inr",
        payment_intent: "pi_whdup",
        metadata: { orderNumber },
      },
    },
  };
  const first = await postStripeWebhook(body);
  assert.equal(first.status, 200);
  const second = await postStripeWebhook(body);
  assert.equal(second.status, 200);
  const fresh = await Order.findOne({ orderNumber }).select("+processedEvents");
  const events = (fresh as any).processedEvents as string[];
  const count = events.filter((e) => e === eventId).length;
  assert.equal(count, 1);
});

test("webhook: signature with t older than 300s -> 400", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripeold@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-stripe-old-${Date.now()}`;
  const body = {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_old",
        payment_status: "paid",
        amount_total: toMinor(total),
        currency: "inr",
        payment_intent: "pi_old",
        metadata: { orderNumber },
      },
    },
  };
  const oldT = Math.floor(Date.now() / 1000) - 400;
  const res = await postStripeWebhook(body, oldT);
  assert.equal(res.status, 400);
});

test("webhook: wrong secret -> 400", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripewrong@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-stripe-wrong-${Date.now()}`;
  const body = {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_wrong",
        payment_status: "paid",
        amount_total: toMinor(total),
        currency: "inr",
        payment_intent: "pi_wrong",
        metadata: { orderNumber },
      },
    },
  };
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const sig = signStripe(raw, t, "wrong_secret");
  const res = await postStripeWebhook(body, t, sig);
  assert.equal(res.status, 400);
});

test("webhook: async_payment_failed on unpaid order -> paymentStatus failed", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripefail@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-stripe-fail-${Date.now()}`;
  const body = {
    id: eventId,
    type: "checkout.session.async_payment_failed",
    data: {
      object: {
        id: "cs_fail",
        payment_status: "unpaid",
        amount_total: toMinor(total),
        currency: "inr",
        payment_intent: "pi_fail",
        metadata: { orderNumber },
      },
    },
  };
  const res = await postStripeWebhook(body);
  assert.equal(res.status, 200);
  const fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "failed");
});

test("webhook: completed+unpaid -> ignored", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      paymentProvider: "stripe",
      customerEmail: "stripeignored@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-stripe-ignored-${Date.now()}`;
  const body = {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_ignored",
        payment_status: "unpaid",
        amount_total: toMinor(total),
        currency: "inr",
        payment_intent: "pi_ignored",
        metadata: { orderNumber },
      },
    },
  };
  const res = await postStripeWebhook(body);
  assert.equal(res.status, 200);
  assert.equal(res.body.ignored, true);
});

// ---------- (d) old route ----------
test("old payment route returns 404", async () => {
  const res = await api("POST", "/api/orders/AP-00001/payment", {
    body: { status: "success", transactionId: "txn", signature: "x" },
    headers: nextIp(),
  });
  assert.equal(res.status, 404);
});

test("GET /api/payments/options lists only configured providers", async () => {
  // Stripe keys set (beforeEach), Razorpay keys absent → only stripe online.
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  const a = await api("GET", "/api/payments/options");
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.data.methods, ["cod", "stripe"]);
  assert.equal(a.body.data.defaultOnline, "stripe");
  assert.equal(a.body.data.razorpayKeyId, null);
  // Razorpay configured too, but default preference is stripe here.
  process.env.RAZORPAY_KEY_ID = "rzp_test_key";
  process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
  const b = await api("GET", "/api/payments/options");
  assert.deepEqual(b.body.data.methods, ["cod", "razorpay", "stripe"]);
  assert.equal(b.body.data.razorpayKeyId, "rzp_test_key");
  assert.equal(JSON.stringify(b.body).includes("rzp_test_secret"), false);
  // Nothing configured → COD only.
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.RAZORPAY_KEY_ID;
  const c = await api("GET", "/api/payments/options");
  assert.deepEqual(c.body.data.methods, ["cod"]);
  assert.equal(c.body.data.defaultOnline, null);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});