import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connect,
  disconnect,
  api,
  seedUser,
  seedProduct,
  validAddress,
  Order,
} from "./helpers";
import { applyPaymentEvent } from "../services/payments/applyPaymentEvent";
import { toMinor } from "../services/payments/config";

let admin: any;

test("setup: connect", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
});

test("applyPaymentEvent paid -> applied", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "online",
    customerEmail: "paid@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  assert.equal(created.status, 201);
  const order = created.body.data;
  const ev = {
    provider: "razorpay" as const,
    eventId: "evt-paid-1",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-paid-1",
    amountMinor: toMinor(order.total),
    currency: "INR",
  };
  const outcome = await applyPaymentEvent(ev);
  assert.equal(outcome.result, "applied");
  const updated = outcome.order as any;
  assert.equal(updated.paymentStatus, "paid");
  assert.equal(updated.status, "confirmed");
});

test("applyPaymentEvent same eventId -> duplicate", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "online",
    customerEmail: "dup@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  const ev = {
    provider: "razorpay" as const,
    eventId: "evt-dup-1",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-dup-1",
    amountMinor: toMinor(order.total),
    currency: "INR",
  };
  const first = await applyPaymentEvent(ev);
  assert.equal(first.result, "applied");
  const second = await applyPaymentEvent(ev);
  assert.equal(second.result, "duplicate");
});

test("applyPaymentEvent amount off by 1 paise -> rejected amount_mismatch", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "online",
    customerEmail: "amt@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  const ev = {
    provider: "razorpay" as const,
    eventId: "evt-amt-1",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-amt-1",
    amountMinor: toMinor(order.total) + 1,
    currency: "INR",
  };
  const outcome = await applyPaymentEvent(ev);
  assert.equal(outcome.result, "rejected");
  assert.equal(outcome.reason, "amount_mismatch");
  const fresh = await Order.findOne({ orderNumber: order.orderNumber });
  assert.equal((fresh as any).paymentStatus, "pending");
});

test("applyPaymentEvent currency USD -> rejected", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "online",
    customerEmail: "cur@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  const ev = {
    provider: "razorpay" as const,
    eventId: "evt-cur-1",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-cur-1",
    amountMinor: toMinor(order.total),
    currency: "USD",
  };
  const outcome = await applyPaymentEvent(ev);
  assert.equal(outcome.result, "rejected");
  assert.equal(outcome.reason, "amount_mismatch");
});

test("applyPaymentEvent failed after paid -> ignored, still paid", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "online",
    customerEmail: "ignored@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  const paidEv = {
    provider: "razorpay" as const,
    eventId: "evt-ignored-paid",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-ignored-paid",
    amountMinor: toMinor(order.total),
    currency: "INR",
  };
  await applyPaymentEvent(paidEv);
  const failedEv = {
    provider: "razorpay" as const,
    eventId: "evt-ignored-failed",
    kind: "failed" as const,
    orderNumber: order.orderNumber,
    amountMinor: toMinor(order.total),
    currency: "INR",
  };
  const outcome = await applyPaymentEvent(failedEv);
  assert.equal(outcome.result, "ignored");
  const fresh = await Order.findOne({ orderNumber: order.orderNumber });
  assert.equal((fresh as any).paymentStatus, "paid");
});

test("applyPaymentEvent provider mismatch -> rejected", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "online",
    customerEmail: "pm@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  // set paymentProvider to stripe on order to force mismatch
  await Order.updateOne({ orderNumber: order.orderNumber }, { $set: { paymentProvider: "stripe" } });
  const ev = {
    provider: "razorpay" as const,
    eventId: "evt-pm-1",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-pm-1",
    amountMinor: toMinor(order.total),
    currency: "INR",
  };
  const outcome = await applyPaymentEvent(ev);
  assert.equal(outcome.result, "rejected");
  assert.equal(outcome.reason, "provider_mismatch");
});

test("applyPaymentEvent COD order -> not_online", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    paymentMethod: "cod",
    customerEmail: "cod@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  const ev = {
    provider: "razorpay" as const,
    eventId: "evt-cod-1",
    kind: "paid" as const,
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-cod-1",
    amountMinor: toMinor(order.total),
    currency: "INR",
  };
  const outcome = await applyPaymentEvent(ev);
  assert.equal(outcome.result, "rejected");
  assert.equal(outcome.reason, "not_online");
});

test("order creation paymentProvider stripe when only razorpay enabled -> 400", async () => {
  delete process.env.PAYMENTS_ENABLED;
  delete process.env.PAYMENT_PROVIDER;
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 1 }],
    paymentMethod: "online",
    paymentProvider: "stripe",
    customerEmail: "stripe400@example.com",
    shippingAddress: validAddress(),
  };
  const res = await api("POST", "/api/orders", { body });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "This payment option is not available");
});

test("order creation with both enabled stores stripe provider", async () => {
  process.env.PAYMENTS_ENABLED = "razorpay,stripe";
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 1 }],
    paymentMethod: "online",
    paymentProvider: "stripe",
    customerEmail: "stripeok@example.com",
    shippingAddress: validAddress(),
  };
  const res = await api("POST", "/api/orders", { body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.paymentProvider, "stripe");
  assert.equal(res.body.data.amountMinor, toMinor(res.body.data.total));
  delete process.env.PAYMENTS_ENABLED;
  delete process.env.PAYMENT_PROVIDER;
});

test("processedEvents not exposed in GET or lookup", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty: 1 }],
    paymentMethod: "online",
    customerEmail: "hidden@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  const order = created.body.data;
  // trigger a payment event
  await applyPaymentEvent({
    provider: "razorpay",
    eventId: "evt-hidden-1",
    kind: "paid",
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-hidden-1",
    amountMinor: toMinor(order.total),
    currency: "INR",
  });
  const getRes = await api("GET", `/api/orders/${order.orderNumber}`, { token: admin.token });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.data.processedEvents, undefined);
  const lookup = await api("POST", "/api/orders/lookup", {
    body: { orderNumber: order.orderNumber, email: "hidden@example.com" },
  });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.data.processedEvents, undefined);
});

test("paid after admin cancelled -> payment recorded, status stays cancelled, refund note", async () => {
  const product = await seedProduct({ price: 100, stock: 50 });
  const created = await api("POST", "/api/orders", {
    body: { items: [{ productId: product._id, qty: 1 }], paymentMethod: "online", customerEmail: "late@example.com", shippingAddress: validAddress() },
  });
  assert.equal(created.status, 201);
  const n = created.body.data.orderNumber;
  await Order.updateOne({ orderNumber: n }, { $set: { status: "cancelled" } });
  const outcome = await applyPaymentEvent({
    provider: "razorpay", eventId: "evt-late-1", kind: "paid", orderNumber: n,
    providerPaymentId: "pay-late-1", amountMinor: toMinor(created.body.data.total), currency: "INR",
  });
  assert.equal(outcome.result, "applied");
  assert.equal(outcome.reason, "needs_refund");
  const after = (await Order.findOne({ orderNumber: n }).lean()) as any;
  assert.equal(after.status, "cancelled");
  assert.equal(after.paymentStatus, "paid");
  assert.ok(after.statusHistory.some((h: any) => /refund needed/.test(String(h.note))));
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
