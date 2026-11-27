import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, disconnect, api, seedUser, seedProduct } from "./helpers";
import Product = require("../models/Product");
import Wishlist = require("../models/Wishlist");

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("wishlist requires authentication", async () => {
  const res = await api("GET", "/api/wishlist");
  assert.equal(res.status, 401);
  assert.equal(res.body.success, false);
});

test("wishlist starts empty, saves products once and is user-scoped", async () => {
  const { user, token } = await seedUser();
  const { token: otherToken } = await seedUser();
  const product = await seedProduct({ price: 120, stock: 10 });

  const empty = await api("GET", "/api/wishlist", { token });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.data.productIds, []);
  assert.equal(empty.body.data.count, 0);

  const added = await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: String(product._id) },
  });
  assert.equal(added.status, 201);
  assert.deepEqual(added.body.data.productIds, [String(product._id)]);
  assert.equal(added.body.data.count, 1);

  const duplicate = await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: String(product._id) },
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.data.count, 1);

  const persisted = await api("GET", "/api/wishlist", { token });
  assert.deepEqual(persisted.body.data.productIds, [String(product._id)]);

  const other = await api("GET", "/api/wishlist", { token: otherToken });
  assert.deepEqual(other.body.data.productIds, []);

  const stored = await Wishlist.findOne({ user: user._id });
  assert.ok(stored);
  assert.equal(stored!.productIds.length, 1);
});

test("wishlist rejects invalid and unavailable products", async () => {
  const { token } = await seedUser();
  const inactive = await seedProduct({ price: 100 });
  await Product.findByIdAndUpdate(inactive._id, { isActive: false });

  const missing = await api("POST", "/api/wishlist/items", { token, body: {} });
  assert.equal(missing.status, 400);

  const malformed = await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: "not-an-object-id" },
  });
  assert.equal(malformed.status, 400);

  const unknown = await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: "64b000000000000000000000" },
  });
  assert.equal(unknown.status, 404);

  const unavailable = await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: String(inactive._id) },
  });
  assert.equal(unavailable.status, 404);
});

test("wishlist removes products idempotently", async () => {
  const { token } = await seedUser();
  const product = await seedProduct({ price: 150 });

  await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: String(product._id) },
  });

  const removed = await api("DELETE", `/api/wishlist/items/${product._id}`, {
    token,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.data.productIds, []);
  assert.equal(removed.body.data.count, 0);

  const again = await api("DELETE", `/api/wishlist/items/${product._id}`, {
    token,
  });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.data.productIds, []);
});

test("wishlist drops products that are no longer available", async () => {
  const { user, token } = await seedUser();
  const product = await seedProduct({ price: 200 });

  await api("POST", "/api/wishlist/items", {
    token,
    body: { productId: String(product._id) },
  });
  await Product.findByIdAndUpdate(product._id, { isActive: false });

  const res = await api("GET", "/api/wishlist", { token });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.productIds, []);
  assert.equal(res.body.data.count, 0);

  const stored = await Wishlist.findOne({ user: user._id });
  assert.ok(stored);
  assert.equal(stored!.productIds.length, 0);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
