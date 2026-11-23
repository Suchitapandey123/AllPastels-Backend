import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connect,
  disconnect,
  api,
  seedUser,
  seedProduct,
  seedCart,
  seedCoupon,
  setCheckoutSettings,
  validAddress,
  Order,
  Counter,
} from "./helpers";
import Coupon = require("../models/Coupon");
import Product = require("../models/Product");
import Cart = require("../models/Cart");

let admin: any;

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
});

// ---------------------------------------------------------------------------
// 1. Normal checkout with configured shipping/tax
// ---------------------------------------------------------------------------
const SETTINGS = {
  shipping: { flatRate: 50, freeShippingThreshold: 500 },
  tax: { ratePercent: 10 },
};

test("normal checkout: server computes subtotal/shipping/tax/total", async () => {
  await setCheckoutSettings(admin.token, SETTINGS);
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 2 }]); // subtotal 400

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), total: 1, tax: 999, shipping: 0, discount: 100000 },
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  const order = res.body.data;
  assert.match(order.orderNumber, /^AP-\d{5}$/);
  assert.equal(order.subtotal, 400);
  assert.equal(order.discount, 0);
  assert.equal(order.shipping, 50); // 400 < 500 threshold
  assert.equal(order.tax, 40); // 10% of 400
  assert.equal(order.total, 490);
  assert.equal(order.coupon, null);
  assert.deepEqual(order.shippingMethod, {
    flatRate: 50,
    freeShippingThreshold: 500,
    free: false,
  });
  assert.equal(order.taxRatePercent, 10);
  assert.deepEqual(order.shippingAddress.city, "Pune");
  // Client-supplied pricing fields must not leak into the response.
  assert.equal(res.body.summary.total, 490);
  assert.equal(res.body.summary.shipping, 50);
  assert.equal(res.body.summary.tax, 40);

  // Stock deducted, cart cleared of purchased items only.
  const p = (await Product.findById(product._id))!;
  assert.equal(p.stock, 98);
  const cart = (await Cart.findOne({ user: user._id }))!;
  assert.equal(cart.items.length, 0);
});

test("free shipping when subtotal reaches the threshold", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 300, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 2 }]); // subtotal 600

  const res = await api("POST", "/api/orders/checkout", { token, body: { shippingAddress: validAddress() } });

  assert.equal(res.status, 201);
  const order = res.body.data;
  assert.equal(order.subtotal, 600);
  assert.equal(order.shipping, 0); // 600 >= 500
  assert.equal(order.tax, 60);
  assert.equal(order.total, 660);
  assert.equal(order.shippingMethod.free, true);
});

// ---------------------------------------------------------------------------
// 2. Coupons
// ---------------------------------------------------------------------------
test("valid percent coupon applies discount, cap and tax on net subtotal", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 300, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 2 }]); // subtotal 600
  const coupon = await seedCoupon({
    type: "percent",
    value: 20, // 120 before cap
    maxDiscountAmount: 100, // cap -> 100
    minOrderAmount: 500,
    expiresAt: new Date(Date.now() + 86400000),
  });

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });

  // minOrderAmount 500 vs subtotal 600: satisfied, order must succeed.
  assert.equal(res.status, 201);
  const order = res.body.data;
  assert.equal(order.subtotal, 600);
  assert.equal(order.discount, 100);
  assert.equal(order.shipping, 0);
  assert.equal(order.tax, 50); // 10% of (600-100)
  assert.equal(order.total, 550);
  assert.equal(order.coupon.code, coupon.code);
  assert.equal(order.coupon.amount, 100);
});

test("valid fixed coupon: subtotal 400 below threshold, tax after discount", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 2 }]); // subtotal 400
  const coupon = await seedCoupon({ type: "fixed", value: 100, minOrderAmount: 0 });

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });

  assert.equal(res.status, 201);
  const order = res.body.data;
  assert.equal(order.discount, 100);
  assert.equal(order.shipping, 50);
  assert.equal(order.tax, 30); // 10% of 300
  assert.equal(order.total, 380);
  assert.equal(order.coupon.amount, 100);
});

test("invalid coupon code is rejected and creates no order", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const beforeCount = await Order.countDocuments({});

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: "NOSUCHCODE" },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /invalid or unknown/i);
  assert.equal(await Order.countDocuments({}), beforeCount);
});

test("expired coupon is rejected", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const coupon = await seedCoupon({
    type: "fixed",
    value: 50,
    expiresAt: new Date(Date.now() - 1000),
  });

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /expired/i);
});

test("inactive coupon is rejected", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const coupon = await seedCoupon({ type: "fixed", value: 50, isActive: false });

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /no longer active/i);
});

test("coupon below minimum order amount is rejected", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]); // subtotal 200
  const coupon = await seedCoupon({ type: "fixed", value: 50, minOrderAmount: 1000 });

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /minimum order/i);
});

test("fixed discount larger than subtotal is clamped and never negative" , async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 2 }]); // subtotal 400
  const coupon = await seedCoupon({ type: "fixed", value: 1000, minOrderAmount: 100 });

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(res.status, 201);
  const order = res.body.data;
  assert.equal(order.discount, 400); // clamped to merchandise value
  assert.equal(order.tax, 0); // 10% of 0
  assert.equal(order.total, 50); // shipping only
  assert.equal(order.coupon.amount, 400);
});

test("coupon total usage limit enforced atomically", async () => {
  const coupon = await seedCoupon({ type: "fixed", value: 10, usageLimit: 1 });
  const results = [];
  for (let i = 0; i < 2; i++) {
    const { user, token } = await seedUser();
    const product = await seedProduct({ price: 200, stock: 100 });
    await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
    const res = await api("POST", "/api/orders/checkout", {
      token,
      body: { shippingAddress: validAddress(), couponCode: coupon.code },
    });
    results.push(res);
  }
  const statuses = results.sort((a, b) => a.status - b.status);
  assert.equal(statuses[0]!.status, 201);
  assert.equal(statuses[1]!.status, 409);
  assert.match(statuses[1]!.body.message, /usage limit/i);
  const fresh = (await Coupon.findById(coupon._id))!;
  assert.equal(fresh.usedCount, 1);
});

test("per-user coupon limit enforced", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  const coupon = await seedCoupon({ type: "fixed", value: 10, perUserLimit: 1 });

  // First order: allowed.
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const first = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(first.status, 201);

  // Second order: rejected.
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const second = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(second.status, 400);
  assert.match(second.body.message, /per-user usage limit/i);
});

test("first-order-only coupon: works once, then rejected; guests rejected", async () => {
  const coupon = await seedCoupon({ type: "fixed", value: 10, firstOrderOnly: true });
  const product = await seedProduct({ price: 200, stock: 100 });
  const { user, token } = await seedUser();

  // Guest attempt rejected upfront (no account to track first-order state).
  const guest = await api("POST", "/api/orders", {
    body: { items: [{ productId: product._id, qty: 1 }], couponCode: coupon.code },
  });
  assert.equal(guest.status, 400);
  assert.match(guest.body.message, /account/i);

  // First order allowed.
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const first = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(first.status, 201);

  // User with any prior order is rejected.
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const second = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(second.status, 400);
  assert.match(second.body.message, /first order/i);
});

// ---------------------------------------------------------------------------
// 2b. Public pricing preview (checkout live coupon display)
// ---------------------------------------------------------------------------
test("preview: valid coupon returns discount without creating or consuming anything", async () => {
  await setCheckoutSettings(admin.token, SETTINGS);
  const product = await seedProduct({ price: 300, stock: 100 });
  const coupon = await seedCoupon({
    type: "percent",
    value: 20,
    maxDiscountAmount: 100,
    minOrderAmount: 500,
  });
  const beforeOrders = await Order.countDocuments({});

  const res = await api("POST", "/api/orders/preview", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      couponCode: coupon.code.toLowerCase(),
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.subtotal, 600);
  assert.equal(res.body.data.discount, 100);
  assert.equal(res.body.data.shipping, 0);
  assert.equal(res.body.data.tax, 50);
  assert.equal(res.body.data.total, 550);
  assert.equal(res.body.data.coupon.code, coupon.code);
  assert.equal(res.body.data.coupon.amount, 100);

  assert.equal(await Order.countDocuments({}), beforeOrders);
  const fresh = (await Coupon.findById(coupon._id))!;
  assert.equal(fresh.usedCount, 0);
  const p = (await Product.findById(product._id))!;
  assert.equal(p.stock, 100);
});

test("preview: invalid coupon and account-only coupons are rejected", async () => {
  await setCheckoutSettings(admin.token, SETTINGS);
  const product = await seedProduct({ price: 300, stock: 100 });
  const accountOnly = await seedCoupon({ type: "fixed", value: 10, perUserLimit: 1 });
  const items = [{ productId: product._id, qty: 1 }];

  const unknown = await api("POST", "/api/orders/preview", {
    body: { items, couponCode: "NOSUCHCODE" },
  });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.message, /invalid or unknown/i);

  const guest = await api("POST", "/api/orders/preview", {
    body: { items, couponCode: accountOnly.code },
  });
  assert.equal(guest.status, 400);
  assert.match(guest.body.message, /account/i);

  const noCoupon = await api("POST", "/api/orders/preview", { body: { items } });
  assert.equal(noCoupon.status, 200);
  assert.equal(noCoupon.body.data.discount, 0);
  assert.equal(noCoupon.body.data.coupon, null);
});

test("preview: signed-in customer gets the same coupon pricing as checkout", async () => {
  await setCheckoutSettings(admin.token, SETTINGS);
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 300, stock: 100 });
  const coupon = await seedCoupon({ type: "fixed", value: 100 });
  await seedCart(user._id, [{ productId: product._id, qty: 2 }]);

  const preview = await api("POST", "/api/orders/preview", {
    token,
    body: {
      items: [{ productId: product._id, qty: 2 }],
      couponCode: coupon.code,
    },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.data.total, 550); // 600 - 100 + 0 shipping + 50 tax

  const checkout = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.data.total, preview.body.data.total);
});

// ---------------------------------------------------------------------------
// 3. Guest direct order path (preserved behavior)
// ---------------------------------------------------------------------------
test("guest direct order: settings at zero keep legacy total = subtotal; client totals ignored", async () => {
  await setCheckoutSettings(admin.token, {
    shipping: { flatRate: 0, freeShippingThreshold: null },
    tax: { ratePercent: 0 },
  });
  const product = await seedProduct({ price: 150, stock: 100 });

  const res = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 2 }],
      total: 1,
      tax: 999,
      shipping: -5,
      discount: 100000,
    },
  });

  assert.equal(res.status, 201);
  const order = res.body.data;
  assert.equal(order.subtotal, 300);
  assert.equal(order.discount, 0);
  assert.equal(order.shipping, 0);
  assert.equal(order.tax, 0);
  assert.equal(order.total, 300);
  assert.equal(order.user, null);
  assert.equal(order.shippingAddress, undefined);
  const p = (await Product.findById(product._id))!;
  assert.equal(p.stock, 98);
});

// ---------------------------------------------------------------------------
// 4. Failure and rollback
// ---------------------------------------------------------------------------
test("insufficient stock: 409, stock unchanged, coupon not consumed, no order", async () => {
  await setCheckoutSettings(admin.token, SETTINGS);
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 3 });
  await seedCart(user._id, [{ productId: product._id, qty: 5 }]);
  const coupon = await seedCoupon({ type: "fixed", value: 10 });
  const beforeCount = await Order.countDocuments({});

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });

  assert.equal(res.status, 409);
  assert.match(res.body.message, /insufficient stock/i);
  const p = (await Product.findById(product._id))!;
  assert.equal(p.stock, 3); // rollback restored any partial deduction
  const fresh = (await Coupon.findById(coupon._id))!;
  assert.equal(fresh.usedCount, 0); // redemption released
  assert.equal(await Order.countDocuments({}), beforeCount);
});

test("inactive product inside cart: 404, stock untouched", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 10 });
  product.isActive = false;
  await product.save();
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const beforeCount = await Order.countDocuments({});

  const res = await api("POST", "/api/orders/checkout", { token, body: { shippingAddress: validAddress() } });

  assert.equal(res.status, 404);
  assert.equal(await Order.countDocuments({}), beforeCount);
  const p = (await Product.findById(product._id))!;
  assert.equal(p.stock, 10);
});

test("order numbers remain sequential AP-xxxxx across paths", async () => {
  const product = await seedProduct({ price: 100, stock: 100 });
  const { user, token } = await seedUser();
  const before = (await Counter.findOne({ _id: "orderNumber" }))!;

  const guest = await api("POST", "/api/orders", {
    body: { items: [{ productId: product._id, qty: 1 }] },
  });
  assert.equal(guest.status, 201);
  await seedCart(user._id, [{ productId: product._id, qty: 1 }]);
  const checkout = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress() },
  });
  assert.equal(checkout.status, 201);

  assert.match(guest.body.data.orderNumber, /^AP-\d{5}$/);
  assert.match(checkout.body.data.orderNumber, /^AP-\d{5}$/);
  const after = (await Counter.findOne({ _id: "orderNumber" }))!;
  // +2 orders since settings usage above kept counter monotonic.
  assert.equal(after.seq, (before ? before.seq : 0) + 2);
});

test("cart-based checkout still removes exactly the purchased items", async () => {
  const { user, token } = await seedUser();
  const productA = await seedProduct({ price: 100, stock: 50 });
  const productB = await seedProduct({ price: 200, stock: 50 });
  await seedCart(user._id, [
    { productId: productA._id, qty: 1 },
    { productId: productB._id, qty: 1 },
  ]);

  const res = await api("POST", "/api/orders/checkout", {
    token,
    body: { shippingAddress: validAddress() },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.items.length, 2);

  const cart = (await Cart.findOne({ user: user._id }))!;
  assert.equal(cart.items.length, 0);
});

test("auth: checkout without token is 401", async () => {
  const res = await api("POST", "/api/orders/checkout", {
    body: { shippingAddress: validAddress() },
  });
  assert.equal(res.status, 401);
});

test("coupon admin APIs require admin", async () => {
  const { token } = await seedUser();
  const denied = await api("POST", "/api/coupons", {
    token,
    body: { code: "HACK", type: "fixed", value: 5 },
  });
  assert.equal(denied.status, 403);

  const noToken = await api("GET", "/api/settings/checkout");
  assert.equal(noToken.status, 200); // public read allowed

  const adminWrite = await api("POST", "/api/coupons", {
    token: admin.token,
    body: { code: `AD${Math.random().toString(36).slice(2, 6).toUpperCase()}`, type: "fixed", value: 5 },
  });
  assert.equal(adminWrite.status, 201);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
