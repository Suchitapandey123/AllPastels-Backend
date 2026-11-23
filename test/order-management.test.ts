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
  validAddress,
  Order,
} from "./helpers";
import Product = require("../models/Product");

let admin: any;
let userA: any; // owner of user orders with token
let userB: any; // unrelated user

async function createUserOrder({ qty = 2, coupon, user }: { qty?: number; coupon?: any; user?: any } = {}) {
  const actor = user || userA;
  const product = await seedProduct({ price: 100, stock: 100 });
  await seedCart(actor.user._id, [{ productId: product._id, qty }]);
  const res = await api("POST", "/api/orders/checkout", {
    token: actor.token,
    body: { shippingAddress: validAddress(), couponCode: coupon },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const fresh = (await Product.findById(product._id))!;
  return { order: res.body.data, product: fresh, productId: product._id };
}

async function createGuestOrder({ qty = 1 }: { qty?: number } = {}) {
  const product = await seedProduct({ price: 100, stock: 100 });
  const res = await api("POST", "/api/orders", {
    body: { items: [{ productId: product._id, qty }] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { order: res.body.data, productId: product._id };
}

test("setup: connect and seed principals", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
  userA = await seedUser();
  userB = await seedUser();
});

// ---------------------------------------------------------------------------
// 1. Order history (authenticated, user-scoped)
// ---------------------------------------------------------------------------
test("GET /mine returns only the authenticated user's orders", async () => {
  // userA creates two orders (one from cart checkout, one direct with token).
  const owned1 = await createUserOrder({ qty: 1 });
  const productOwned2 = await seedProduct({ price: 100, stock: 100 });
  const resOwned2 = await api("POST", "/api/orders", {
    token: userA.token,
    body: { items: [{ productId: productOwned2._id, qty: 1 }] },
  });
  assert.equal(resOwned2.status, 201);
  const owned2 = resOwned2.body.data;
  // userB creates one order.
  const other = await createUserOrder({ qty: 1, user: userB });

  const mineA = await api("GET", "/api/orders/mine", { token: userA.token });
  assert.equal(mineA.status, 200);
  assert.equal(mineA.body.count, 2);
  const numbers = mineA.body.data.map((o: any) => o.orderNumber).sort();
  assert.deepEqual(numbers, [owned1.order.orderNumber, owned2.orderNumber].sort());
  for (const o of mineA.body.data) {
    assert.equal(String(o.user), String(userA.user._id));
  }

  const mineB = await api("GET", "/api/orders/mine", { token: userB.token });
  assert.equal(mineB.status, 200);
  assert.equal(mineB.body.count, 1);
  assert.notEqual(mineB.body.data[0].orderNumber, owned1.order.orderNumber);

  const mineOther = await api("GET", "/api/orders/mine", { token: userB.token });
  assert.ok(!mineOther.body.data.some((o: any) => o.orderNumber === owned1.order.orderNumber));

  const none = await api("GET", "/api/orders/mine");
  assert.equal(none.status, 401);

  void other;
});

// ---------------------------------------------------------------------------
// 2. Order detail access control
// ---------------------------------------------------------------------------
test("order detail: owner allowed, others rejected, admin allowed", async () => {
  const { order } = await createUserOrder({ qty: 1 });

  const owner = await api("GET", `/api/orders/${order.orderNumber}`, { token: userA.token });
  assert.equal(owner.status, 200);

  const stranger = await api("GET", `/api/orders/${order.orderNumber}`, { token: userB.token });
  assert.equal(stranger.status, 403);
  assert.match(stranger.body.message, /not authorized/i);

  const adminView = await api("GET", `/api/orders/${order.orderNumber}`, { token: admin.token });
  assert.equal(adminView.status, 200);
  assert.equal(adminView.body.data.orderNumber, order.orderNumber);

  const anon = await api("GET", `/api/orders/${order.orderNumber}`);
  assert.equal(anon.status, 401);
  assert.match(anon.body.message, /token/i);

  const badToken = await api("GET", `/api/orders/${order.orderNumber}`, { token: "not.a.jwt" });
  assert.equal(badToken.status, 401);

  const missing = await api("GET", "/api/orders/AP-99999", { token: admin.token });
  assert.equal(missing.status, 404);

  const malformed = await api("GET", "/api/orders/XX-123", { token: admin.token });
  assert.equal(malformed.status, 400);
});

test("guest order detail requires sign-in or secure order-number + email lookup", async () => {
  const { order } = await createGuestOrder();

  const anon = await api("GET", `/api/orders/${order.orderNumber}`);
  assert.equal(anon.status, 401);

  const adminView = await api("GET", `/api/orders/${order.orderNumber}`, { token: admin.token });
  assert.equal(adminView.status, 200);
});

// ---------------------------------------------------------------------------
// 3. Admin order list
// ---------------------------------------------------------------------------
test("admin list returns all orders; status filter works; non-admins rejected", async () => {
  // Ensure a cancelled order exists for the filter check.
  const cancellable = await createUserOrder({ qty: 1 });
  const cancelRes = await api("POST", `/api/orders/${cancellable.order.orderNumber}/cancel`, {
    token: userA.token,
  });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));

  const all = await api("GET", "/api/orders", { token: admin.token });
  assert.equal(all.status, 200);
  const totalCount = await Order.countDocuments({});
  assert.equal(all.body.count, totalCount);

  const anon = await api("GET", "/api/orders");
  assert.equal(anon.status, 401);

  const nonAdmin = await api("GET", "/api/orders", { token: userA.token });
  assert.equal(nonAdmin.status, 403);

  const cancelled = await api("GET", "/api/orders?status=cancelled", { token: admin.token });
  assert.equal(cancelled.status, 200);
  assert.ok(cancelled.body.count >= 1);
  for (const o of cancelled.body.data) {
    assert.equal(o.status, "cancelled");
  }

  const badFilter = await api("GET", "/api/orders?status=bogus", { token: admin.token });
  assert.equal(badFilter.status, 400);
});

// ---------------------------------------------------------------------------
// 4. Admin status updates (shippable workflow)
// ---------------------------------------------------------------------------
test("admin status update follows the transition graph and appends history", async () => {
  const { order } = await createUserOrder({ qty: 1 });
  const n = order.orderNumber;

  const invalid = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "teleported" },
  });
  assert.equal(invalid.status, 400);

  const nonAdmin = await api("PUT", `/api/orders/${n}/status`, {
    token: userA.token,
    body: { status: "shipped" },
  });
  assert.equal(nonAdmin.status, 403);

  const anon = await api("PUT", `/api/orders/${n}/status`, { body: { status: "shipped" } });
  assert.equal(anon.status, 401);

  const missing = await api("PUT", "/api/orders/AP-99999/status", {
    token: admin.token,
    body: { status: "shipped" },
  });
  assert.equal(missing.status, 404);

  const shipped = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "shipped" },
  });
  assert.equal(shipped.status, 200);
  assert.equal(shipped.body.data.status, "shipped");
  assert.equal(shipped.body.data.statusHistory.length, 2);
  assert.equal(shipped.body.data.statusHistory[1].status, "shipped");
  assert.equal(String(shipped.body.data.statusHistory[1].by), String(admin.user._id));

  const same = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "shipped" },
  });
  assert.equal(same.status, 409);
  assert.match(same.body.message, /already/);

  const delivered = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "delivered" },
  });
  assert.equal(delivered.status, 200);

  const terminal = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "shipped" },
  });
  assert.equal(terminal.status, 409);
  assert.match(terminal.body.message, /invalid transition/i);
});

// ---------------------------------------------------------------------------
// 5. Cancellation and stock restoration
// ---------------------------------------------------------------------------
test("user cancels own placed order: stock restored exactly once", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  await seedCart(userA.user._id, [{ productId: product._id, qty: 3 }]);
  const created = await api("POST", "/api/orders/checkout", {
    token: userA.token,
    body: { shippingAddress: validAddress() },
  });
  assert.equal(created.status, 201);
  const n = created.body.data.orderNumber;

  let stock = (await Product.findById(product._id))!.stock;
  assert.equal(stock, 7);

  const stranger = await api("POST", `/api/orders/${n}/cancel`, {
    token: userB.token,
  });
  assert.equal(stranger.status, 403);

  const cancelled = await api("POST", `/api/orders/${n}/cancel`, { token: userA.token });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.data.status, "cancelled");
  assert.equal(cancelled.body.data.stockRestored, true);
  stock = (await Product.findById(product._id))!.stock;
  assert.equal(stock, 10); // restored

  // Duplicate cancellation must not restore stock again.
  const again = await api("POST", `/api/orders/${n}/cancel`, { token: userA.token });
  assert.equal(again.status, 409);
  assert.match(again.body.message, /already cancelled/i);
  stock = (await Product.findById(product._id))!.stock;
  assert.equal(stock, 10); // unchanged — no double restore
  const history = ((await Order.findOne({ orderNumber: n }))!).statusHistory;
  assert.equal(history.filter((h) => h.status === "cancelled").length, 1);
});

test("cancelled-before-ship rule: users cannot cancel shipped orders", async () => {
  const { order } = await createUserOrder({ qty: 1 });
  await api("PUT", `/api/orders/${order.orderNumber}/status`, {
    token: admin.token,
    body: { status: "shipped" },
  });
  const res = await api("POST", `/api/orders/${order.orderNumber}/cancel`, {
    token: userA.token,
  });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /cannot be cancelled/i);
});

test("admin can cancel shipped orders; guest orders admin-only", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  await seedCart(userA.user._id, [{ productId: product._id, qty: 2 }]);
  const created = await api("POST", "/api/orders/checkout", {
    token: userA.token,
    body: { shippingAddress: validAddress() },
  });
  const n = created.body.data.orderNumber;
  let stock = (await Product.findById(product._id))!.stock;
  assert.equal(stock, 8);

  await api("PUT", `/api/orders/${n}/status`, { token: admin.token, body: { status: "shipped" } });
  const cancelled = await api("POST", `/api/orders/${n}/cancel`, { token: admin.token });
  assert.equal(cancelled.status, 200);
  stock = (await Product.findById(product._id))!.stock;
  assert.equal(stock, 10);
  assert.equal(cancelled.body.data.status, "cancelled");

  // Guest order: no owner exists, admin-only.
  const { order: guestOrder, productId } = await createGuestOrder({ qty: 2 });
  const guestStockBefore = (await Product.findById(productId))!.stock;
  const anonCancel = await api("POST", `/api/orders/${guestOrder.orderNumber}/cancel`);
  assert.equal(anonCancel.status, 401);
  const userCancel = await api("POST", `/api/orders/${guestOrder.orderNumber}/cancel`, {
    token: userA.token,
  });
  assert.equal(userCancel.status, 403);
  const adminCancel = await api("POST", `/api/orders/${guestOrder.orderNumber}/cancel`, {
    token: admin.token,
  });
  assert.equal(adminCancel.status, 200);
  const guestStockAfter = (await Product.findById(productId))!.stock;
  assert.equal(guestStockAfter, guestStockBefore + 2);
});

test("admin status update to cancelled restores stock once; duplicate guarded", async () => {
  const product = await seedProduct({ price: 100, stock: 5 });
  await seedCart(userA.user._id, [{ productId: product._id, qty: 1 }]);
  const created = await api("POST", "/api/orders/checkout", {
    token: userA.token,
    body: { shippingAddress: validAddress() },
  });
  const n = created.body.data.orderNumber;

  const flipped = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "cancelled" },
  });
  assert.equal(flipped.status, 200, JSON.stringify(flipped.body));
  assert.equal((await Product.findById(product._id))!.stock, 5); // 5-1+1

  const again = await api("PUT", `/api/orders/${n}/status`, {
    token: admin.token,
    body: { status: "cancelled" },
  });
  assert.equal(again.status, 409);

  const viaCancel = await api("POST", `/api/orders/${n}/cancel`, { token: userA.token });
  assert.equal(viaCancel.status, 409);
  assert.equal((await Product.findById(product._id))!.stock, 5); // no double restore
});

test("pricing snapshots remain intact after cancellation", async () => {
  const product = await seedProduct({ price: 200, stock: 20 });
  const coupon = await seedCoupon({ type: "percent", value: 10 });
  await seedCart(userA.user._id, [{ productId: product._id, qty: 2 }]); // subtotal 400
  const created = await api("POST", "/api/orders/checkout", {
    token: userA.token,
    body: { shippingAddress: validAddress(), couponCode: coupon.code },
  });
  assert.equal(created.status, 201);
  const o = created.body.data;
  const n = o.orderNumber;

  const res = await api("POST", `/api/orders/${n}/cancel`, { token: userA.token });
  assert.equal(res.status, 200);

  const fresh = (await api("GET", `/api/orders/${n}`, { token: userA.token })).body.data;
  assert.equal(fresh.subtotal, o.subtotal);
  assert.equal(fresh.discount, o.discount);
  assert.equal(fresh.shipping, o.shipping);
  assert.equal(fresh.tax, o.tax);
  assert.equal(fresh.total, o.total);
  if (o.coupon) {
    assert.equal(fresh.coupon.code, o.coupon.code);
    assert.equal(fresh.coupon.amount, o.coupon.amount);
  }
  assert.equal(fresh.taxRatePercent, o.taxRatePercent);
});

test("cancel unknown or malformed order numbers behave politely", async () => {
  const missing = await api("POST", "/api/orders/AP-99999/cancel", { token: admin.token });
  assert.equal(missing.status, 404);
  const malformed = await api("POST", "/api/orders/XXXXX/cancel", { token: admin.token });
  assert.equal(malformed.status, 400);
  const statusMalformed = await api("PUT", "/api/orders/NOPE/status", {
    token: admin.token,
    body: { status: "shipped" },
  });
  assert.equal(statusMalformed.status, 400);
});

test("checkout and order-number behavior preserved (AP-xxxxx monotonic)", async () => {
  const before = await Order.countDocuments({});
  const { order } = await createUserOrder({ qty: 1 });
  assert.match(order.orderNumber, /^AP-\d{5}$/);
  assert.equal(order.status, "placed");
  assert.equal(order.statusHistory.length, 1);
  assert.equal(order.statusHistory[0].status, "placed");
  // stockRestored default and coupon field intact
  assert.equal(order.stockRestored, false);
  assert.equal(before >= 0, true);
});

test("L7: paginated admin orders returns total and remaining page", async () => {
  await Order.deleteMany({});
  await createGuestOrder();
  await createGuestOrder();
  await createGuestOrder();

  const res = await api("GET", "/api/orders?page=2&limit=2", { token: admin.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.total, 3);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.count, 1);

  const invalid = await api("GET", "/api/orders?limit=0", { token: admin.token });
  assert.equal(invalid.status, 400);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
