import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connect,
  disconnect,
  api,
  seedUser,
  seedProduct,
  seedCart,
  validAddress,
  Order,
} from "./helpers";
import Product = require("../models/Product");
import mailer = require("../utils/mailer");
import { applyPaymentEvent } from "../services/payments/applyPaymentEvent";
import { toMinor } from "../services/payments/config";
const { buildOrderConfirmationEmail, buildAdminOrderEmail, buildOrderStatusEmail } = mailer;

let admin: any;
let user: any;
async function createDirectOrder({
  qty = 1,
  email = "buyer@example.com",
  paymentMethod = "cod",
  idempotencyKey,
  size,
  token,
}: {
  qty?: number;
  email?: string;
  paymentMethod?: string;
  idempotencyKey?: string;
  size?: string;
  token?: string;
} = {}) {
  const product = await seedProduct({ price: 100, stock: 50 });
  const body = {
    items: [{ productId: product._id, qty, ...(size ? { size } : {}) }],
    paymentMethod,
    customerEmail: token ? undefined : email,
    shippingAddress: validAddress(),
  };
  if (idempotencyKey) (body as any).idempotencyKey = idempotencyKey;
  const res = await api("POST", "/api/orders", { body, token });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { order: res.body.data, product, productId: product._id };
}

test("setup: connect and seed principals", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
  user = await seedUser();
});

test("new orders persist contact, payment and size details", async () => {
  const { order } = await createDirectOrder({
    qty: 2,
    email: "Shopper@Example.com",
    paymentMethod: "cod",
    size: "M",
  });
  assert.equal(order.customerEmail, "shopper@example.com");
  assert.equal(order.paymentMethod, "cod");
  assert.equal(order.paymentStatus, "pending");
  assert.equal(order.items[0].size, "M");
  assert.equal(order.status, "placed");
  assert.equal(order.adminNotes, undefined);
  assert.equal(order.idempotencyKey, undefined);
});

test("idempotent direct checkout returns the same order and deducts stock once", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  const key = "checkout-attempt-001";
  const body = {
    items: [{ productId: product._id, qty: 2 }],
    customerEmail: "retry@example.com",
    shippingAddress: validAddress(),
    idempotencyKey: key,
  };
  const first = await api("POST", "/api/orders", { body });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await api("POST", "/api/orders", { body });
  assert.equal(second.status, 200);
  assert.equal(second.body.replayed, true);
  assert.equal(second.body.data.orderNumber, first.body.data.orderNumber);
  assert.equal((await Product.findById(product._id))!.stock, 8);
  assert.equal(await Order.countDocuments({ idempotencyKey: key }), 1);
});

test("guest lookup requires the matching email and never exposes internal notes", async () => {
  const { order } = await createDirectOrder({ email: "lookup@example.com" });
  const note = await api("POST", `/api/orders/${order.orderNumber}/notes`, {
    token: admin.token,
    body: { note: "Packed with tissue paper" },
  });
  assert.equal(note.status, 200);

  const ok = await api("POST", "/api/orders/lookup", {
    body: { orderNumber: order.orderNumber, email: "lookup@example.com" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.orderNumber, order.orderNumber);
  assert.equal(ok.body.data.adminNotes, undefined);

  const wrong = await api("POST", "/api/orders/lookup", {
    body: { orderNumber: order.orderNumber, email: "other@example.com" },
  });
  assert.equal(wrong.status, 404);

  const adminView = await api("GET", `/api/orders/${order.orderNumber}`, {
    token: admin.token,
  });
  assert.equal(adminView.status, 200);
  assert.equal(adminView.body.data.adminNotes.length, 1);
  assert.match(adminView.body.data.adminNotes[0].text, /tissue/);
});

test("admin order list supports search, status, payment and date filters", async () => {
  const { order } = await createDirectOrder({ email: "filter-target@example.com" });
  await api("PUT", `/api/orders/${order.orderNumber}/status`, {
    token: admin.token,
    body: { status: "shipped" },
  });

  const searched = await api(
    "GET",
    "/api/orders?q=filter-target",
    { token: admin.token }
  );
  assert.equal(searched.status, 200);
  assert.ok(searched.body.data.some((o: any) => o.orderNumber === order.orderNumber));

  const byStatus = await api("GET", "/api/orders?status=shipped", {
    token: admin.token,
  });
  assert.equal(byStatus.status, 200);
  assert.ok(byStatus.body.data.every((o: any) => o.status === "shipped"));

  const byPayment = await api("GET", "/api/orders?paymentStatus=pending", {
    token: admin.token,
  });
  assert.equal(byPayment.status, 200);
  assert.ok(byPayment.body.data.every((o: any) => o.paymentStatus === "pending"));

  const byDate = await api(
    "GET",
    "/api/orders?from=2000-01-01&to=2999-12-31",
    { token: admin.token }
  );
  assert.equal(byDate.status, 200);
  assert.ok(byDate.body.data.length >= 1);

  const badRange = await api(
    "GET",
    "/api/orders?from=2999-01-01&to=2000-01-01",
    { token: admin.token }
  );
  assert.equal(badRange.status, 400);
});

test("online payment is blocked from fulfilment until webhook verification", async () => {
  const { order, productId } = await createDirectOrder({
    paymentMethod: "online",
    email: "online@example.com",
    qty: 2,
  });
  assert.equal(order.paymentStatus, "pending");

  const premature = await api("PUT", `/api/orders/${order.orderNumber}/status`, {
    token: admin.token,
    body: { status: "confirmed" },
  });
  assert.equal(premature.status, 409);
  assert.match(premature.body.message, /payment is not verified/i);

  const transactionId = "txn-success-001";
  const success = await applyPaymentEvent({
    provider: "razorpay",
    eventId: `legacy-${transactionId}`,
    kind: "paid",
    orderNumber: order.orderNumber,
    providerPaymentId: transactionId,
    amountMinor: toMinor(order.total),
    currency: "INR",
  });
  assert.equal(success.result, "applied");
  const successOrder = success.order as any;
  assert.equal(successOrder.paymentStatus, "paid");
  assert.equal(successOrder.status, "confirmed");
  assert.equal(successOrder.paymentReference, transactionId);
  assert.ok(successOrder.paidAt);
  assert.equal((await Product.findById(productId))!.stock, 48);

  const replay = await applyPaymentEvent({
    provider: "razorpay",
    eventId: `legacy-${transactionId}`,
    kind: "paid",
    orderNumber: order.orderNumber,
    providerPaymentId: transactionId,
    amountMinor: toMinor(order.total),
    currency: "INR",
  });
  assert.equal(replay.result, "duplicate");
});

test("failed online payment keeps stock reserved and a later success pays", async () => {
  const { order, productId } = await createDirectOrder({
    paymentMethod: "online",
    email: "failed@example.com",
    qty: 3,
  });
  assert.equal((await Product.findById(productId))!.stock, 47);

  const transactionId = "txn-failed-001";
  const failed = await applyPaymentEvent({
    provider: "razorpay",
    eventId: `legacy-${transactionId}`,
    kind: "failed",
    orderNumber: order.orderNumber,
    providerPaymentId: transactionId,
    amountMinor: toMinor(order.total),
    currency: "INR",
  });
  assert.equal(failed.result, "applied");
  const failedOrder = failed.order as any;
  assert.equal(failedOrder.status, "placed");
  assert.equal(failedOrder.paymentStatus, "failed");
  assert.equal((await Product.findById(productId))!.stock, 47);

  const badSignature = await api("POST", `/api/orders/${order.orderNumber}/payment`, {
    body: { status: "success", transactionId, signature: "not-valid" },
  });
  assert.equal(badSignature.status, 404);

  const lateSuccess = await applyPaymentEvent({
    provider: "razorpay",
    eventId: "legacy-txn-late-001",
    kind: "paid",
    orderNumber: order.orderNumber,
    providerPaymentId: "txn-late-001",
    amountMinor: toMinor(order.total),
    currency: "INR",
  });
  assert.equal(lateSuccess.result, "applied");
  const lateOrder = lateSuccess.order as any;
  assert.equal(lateOrder.paymentStatus, "paid");
  assert.equal(lateOrder.status, "confirmed");
  assert.equal((await Product.findById(productId))!.stock, 47);
});

test("COD delivered marks payment paid; refunds set payment refunded", async () => {
  const { order } = await createDirectOrder({ email: "cod@example.com" });
  const n = order.orderNumber;

  for (const status of ["confirmed", "processing", "shipped", "delivered"]) {
    const res = await api("PUT", `/api/orders/${n}/status`, {
      token: admin.token,
      body: { status, note: status === "shipped" ? "BlueDart AWB 123" : undefined },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    if (status === "delivered") {
      assert.equal(res.body.data.paymentStatus, "paid");
      assert.ok(res.body.data.paidAt);
    }
  }

  const refund = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "refunded" },
  });
  assert.equal(refund.status, 200);
  assert.equal(refund.body.data.paymentStatus, "refunded");
});

test("cart checkout also supports idempotency and size snapshots", async () => {
  const product = await seedProduct({ price: 150, stock: 5 });
  await seedCart(user.user._id, [{ productId: product._id, qty: 2, size: "L" }]);
  const key = "cart-checkout-key-001";
  const body = {
    shippingAddress: validAddress(),
    idempotencyKey: key,
  };
  const first = await api("POST", "/api/orders/checkout", {
    token: user.token,
    body,
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.data.items[0].size, "L");

  const replay = await api("POST", "/api/orders/checkout", {
    token: user.token,
    body,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.data.orderNumber, first.body.data.orderNumber);
  assert.equal((await Product.findById(product._id))!.stock, 3);
});

test("email templates contain totals, items, tracking and admin links", async () => {
  const { order } = await createDirectOrder({ email: "templates@example.com", size: "S" });
  const items = [
    {
      name: "Linen Shirt",
      size: "S",
      quantity: 1,
      price: 100,
      lineTotal: 100,
      image: "",
    },
  ];
  const customer = buildOrderConfirmationEmail({ order, items });
  assert.match(customer.html, /templates@example\.com|View your order/);
  assert.match(customer.html, /Linen Shirt/);
  assert.match(customer.html, /Order number/);
  assert.match(customer.text, /View your order:/);

  const adminMail = buildAdminOrderEmail({ order, items });
  assert.match(adminMail.subject, /New order/);
  assert.match(adminMail.html, /Open in admin panel|New order received/);

  const statusMail = buildOrderStatusEmail({
    order,
    items,
    status: "shipped",
    previousStatus: "processing",
  });
  assert.match(statusMail.subject, /on its way/i);
  assert.match(statusMail.html, /Track your order/);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
