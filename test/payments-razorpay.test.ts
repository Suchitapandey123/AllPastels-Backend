import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import crypto from "node:crypto";
import { connect, disconnect, api, seedUser, seedProduct, validAddress, Order } from "./helpers";
import { setRazorpayHttpForTests } from "../services/payments/razorpay";
import { toMinor } from "../services/payments/config";

if (!process.env.PROXY_SHARED_SECRET) process.env.PROXY_SHARED_SECRET = "test_proxy_secret_0123456789abcdef0123";
let ipCounter = 1;
function nextIp(): Record<string, string> {
  return { "X-Proxy-Secret": process.env.PROXY_SHARED_SECRET as string, "X-Forwarded-For": `10.30.0.${ipCounter++}` };
}

let base = "";
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.RAZORPAY_KEY_ID = "rzp_test_key";
  process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
  process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_webhook_secret";
  process.env.PAYMENT_PROVIDER = "razorpay";
  process.env.PAYMENTS_ENABLED = "razorpay";
  setRazorpayHttpForTests(null);
});

afterEach(() => {
  setRazorpayHttpForTests(null);
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

test("setup: connect to test database", { concurrency: false }, async () => {
  base = await connect();
});

// ---------- (a) start ----------
test("start: guest with valid lookupToken -> 200 and providerOrderId saved; reused on 2nd call", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      paymentMethod: "online",
      customerEmail: "gueststart@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  assert.equal(created.status, 201);
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  let createCalls = 0;
  setRazorpayHttpForTests(async (method, path) => {
    if (method === "POST" && path === "/orders") {
      createCalls++;
      return { status: 200, json: { id: "order_rzp_start", amount: toMinor(total), currency: "INR", status: "created" } };
    }
    return { status: 404, json: {} };
  });

  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.provider, "razorpay");
  assert.equal(res.body.data.providerOrderId, "order_rzp_start");
  const saved = await Order.findOne({ orderNumber });
  assert.equal((saved as any).providerOrderId, "order_rzp_start");

  const res2 = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res2.status, 200);
  assert.equal(res2.body.data.providerOrderId, "order_rzp_start");
  assert.equal(createCalls, 1);
});

test("start: wrong token -> 404", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "wrongtoken@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken: "not-a-valid-token" },
    headers: nextIp(),
  });
  assert.equal(res.status, 404);
});

test("start: account order started by another user -> 404", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const userA = await seedUser({ email: "usera@example.com" });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "usera@example.com",
      shippingAddress: validAddress(),
    },
    token: userA.token,
    headers: nextIp(),
  });
  assert.equal(created.status, 201);
  const orderNumber = created.body.data.orderNumber;

  const userB = await seedUser({ email: "userb@example.com" });
  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber },
    token: userB.token,
    headers: nextIp(),
  });
  assert.equal(res.status, 404);
});

test("start: COD order -> 409", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "cod",
      customerEmail: "codstart@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 409);
});

test("start: not configured -> 503", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "notcfg@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  const res = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(res.status, 503);
});

// ---------- (b) verify ----------
test("verify: valid signature + captured payment -> 200, order paid+confirmed", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      paymentMethod: "online",
      customerEmail: "verifyok@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  setRazorpayHttpForTests(async (method, path) => {
    if (method === "POST" && path === "/orders") {
      return { status: 200, json: { id: "order_rzp_verify", amount: toMinor(total), currency: "INR", status: "created" } };
    }
    return { status: 404, json: {} };
  });
  const startRes = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  assert.equal(startRes.status, 200);
  const razorpayOrderId = startRes.body.data.providerOrderId;

  const paymentId = "pay_verify_1";
  setRazorpayHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/payments/${paymentId}`) {
      return { status: 200, json: { id: paymentId, order_id: razorpayOrderId, status: "captured", amount: toMinor(total), currency: "INR" } };
    }
    return { status: 404, json: {} };
  });

  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET as string).update(`${razorpayOrderId}|${paymentId}`).digest("hex");
  const res = await api("POST", "/api/payments/razorpay/verify", {
    body: { orderNumber, razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId, razorpay_signature: sig },
    headers: nextIp(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");
  assert.equal((fresh as any).status, "confirmed");
});

test("verify: bad signature -> 400", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "verifybad@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  setRazorpayHttpForTests(async (method, path) => {
    if (method === "POST" && path === "/orders") {
      return { status: 200, json: { id: "order_rzp_verifybad", amount: toMinor(total), currency: "INR", status: "created" } };
    }
    return { status: 404, json: {} };
  });
  const startRes = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  const razorpayOrderId = startRes.body.data.providerOrderId;

  const res = await api("POST", "/api/payments/razorpay/verify", {
    body: { orderNumber, razorpay_order_id: razorpayOrderId, razorpay_payment_id: "pay_x", razorpay_signature: "deadbeef" },
    headers: nextIp(),
  });
  assert.equal(res.status, 400);
});

test("verify: captured but amount differs -> 409, order not paid", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      paymentMethod: "online",
      customerEmail: "verifyamt@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  setRazorpayHttpForTests(async (method, path) => {
    if (method === "POST" && path === "/orders") {
      return { status: 200, json: { id: "order_rzp_verifyamt", amount: toMinor(total), currency: "INR", status: "created" } };
    }
    return { status: 404, json: {} };
  });
  const startRes = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  const razorpayOrderId = startRes.body.data.providerOrderId;

  const paymentId = "pay_amt_1";
  setRazorpayHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/payments/${paymentId}`) {
      return { status: 200, json: { id: paymentId, order_id: razorpayOrderId, status: "captured", amount: toMinor(total) + 1, currency: "INR" } };
    }
    return { status: 404, json: {} };
  });
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET as string).update(`${razorpayOrderId}|${paymentId}`).digest("hex");
  const res = await api("POST", "/api/payments/razorpay/verify", {
    body: { orderNumber, razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId, razorpay_signature: sig },
    headers: nextIp(),
  });
  assert.equal(res.status, 409);
  const fresh = await Order.findOne({ orderNumber });
  assert.notEqual((fresh as any).paymentStatus, "paid");
});

test("verify: authorized -> 202 pending", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "verifyauth@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;
  const total = created.body.data.total;

  setRazorpayHttpForTests(async (method, path) => {
    if (method === "POST" && path === "/orders") {
      return { status: 200, json: { id: "order_rzp_verifyauth", amount: toMinor(total), currency: "INR", status: "created" } };
    }
    return { status: 404, json: {} };
  });
  const startRes = await api("POST", "/api/payments/start", {
    body: { orderNumber, lookupToken },
    headers: nextIp(),
  });
  const razorpayOrderId = startRes.body.data.providerOrderId;

  const paymentId = "pay_auth_1";
  setRazorpayHttpForTests(async (method, path) => {
    if (method === "GET" && path === `/payments/${paymentId}`) {
      return { status: 200, json: { id: paymentId, order_id: razorpayOrderId, status: "authorized", amount: toMinor(total), currency: "INR" } };
    }
    return { status: 404, json: {} };
  });
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET as string).update(`${razorpayOrderId}|${paymentId}`).digest("hex");
  const res = await api("POST", "/api/payments/razorpay/verify", {
    body: { orderNumber, razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId, razorpay_signature: sig },
    headers: nextIp(),
  });
  assert.equal(res.status, 202);
  assert.equal(res.body.pending, true);
  assert.equal(res.body.data.paymentStatus, "pending");
});

// ---------- (c) webhook ----------
function signWebhook(raw: string): string {
  return crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET as string).update(raw).digest("hex");
}

async function postWebhook(bodyObj: unknown, eventId?: string, sigOverride?: string) {
  const raw = JSON.stringify(bodyObj);
  const sig = sigOverride ?? signWebhook(raw);
  const res = await fetch(`${base}/api/payments/razorpay/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Razorpay-Signature": sig,
      ...(eventId ? { "X-Razorpay-Event-Id": eventId } : {}),
    },
    body: raw,
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body: json };
}

test("webhook: valid payment.captured -> 200 and order paid", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "whpaid@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-wh-${Date.now()}`;
  const body = {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_wh_1",
          order_id: "order_rzp_wh",
          status: "captured",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const res = await postWebhook(body, eventId);
  assert.equal(res.status, 200);
  const fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");
  assert.equal((fresh as any).status, "confirmed");
});

test("webhook: same event id again -> 200 and processedEvents has it once", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "whdup@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const eventId = `evt-whdup-${Date.now()}`;
  const body = {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_whdup",
          order_id: "order_rzp_whdup",
          status: "captured",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const first = await postWebhook(body, eventId);
  assert.equal(first.status, 200);
  const second = await postWebhook(body, eventId);
  assert.equal(second.status, 200);
  const fresh = await Order.findOne({ orderNumber }).select("+processedEvents");
  const events = (fresh as any).processedEvents as string[];
  const count = events.filter((e) => e === eventId).length;
  assert.equal(count, 1);
});

test("webhook: bad signature -> 400 and unchanged", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "whbad@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const body = {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_whbad",
          order_id: "order_rzp_whbad",
          status: "captured",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const res = await postWebhook(body, `evt-whbad-${Date.now()}`, "invalidsignature");
  assert.equal(res.status, 400);
  const fresh = await Order.findOne({ orderNumber });
  assert.notEqual((fresh as any).paymentStatus, "paid");
});

test("webhook: failed then captured then failed-after-paid", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "whfail@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  // failed on unpaid
  const failedBody = {
    event: "payment.failed",
    payload: {
      payment: {
        entity: {
          id: "pay_whfail1",
          order_id: "order_rzp_whfail",
          status: "failed",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const r1 = await postWebhook(failedBody, `evt-whfail1-${Date.now()}`);
  assert.equal(r1.status, 200);
  let fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "failed");
  assert.equal((fresh as any).status, "placed");

  // captured -> paid
  const capturedBody = {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_whcap",
          order_id: "order_rzp_whcap",
          status: "captured",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const r2 = await postWebhook(capturedBody, `evt-whcap-${Date.now()}`);
  assert.equal(r2.status, 200);
  fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");

  // failed after paid -> still paid
  const failed2Body = {
    event: "payment.failed",
    payload: {
      payment: {
        entity: {
          id: "pay_whfail2",
          order_id: "order_rzp_whfail2",
          status: "failed",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const r3 = await postWebhook(failed2Body, `evt-whfail2-${Date.now()}`);
  assert.equal(r3.status, 200);
  fresh = await Order.findOne({ orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");
});

test("webhook: unknown event -> 200 ignored", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      paymentMethod: "online",
      customerEmail: "whunknown@example.com",
      shippingAddress: validAddress(),
    },
    headers: nextIp(),
  });
  const orderNumber = created.body.data.orderNumber;
  const total = created.body.data.total;

  const body = {
    event: "refund.processed",
    payload: {
      payment: {
        entity: {
          id: "pay_whunk",
          order_id: "order_rzp_whunk",
          status: "refunded",
          amount: toMinor(total),
          currency: "INR",
          notes: { orderNumber },
        },
      },
    },
  };
  const res = await postWebhook(body, `evt-whunk-${Date.now()}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.ignored, true);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
