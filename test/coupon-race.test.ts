import assert from "node:assert/strict";
import { test } from "node:test";
import crypto from "node:crypto";
import {
  connect,
  disconnect,
  api,
  seedUser,
  seedProduct,
  seedCoupon,
} from "./helpers";
import Coupon = require("../models/Coupon");
import Product = require("../models/Product");

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("perUserLimit 1: 5 parallel orders by same user -> exactly 1 succeeds", async () => {
  const { token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  const coupon = await seedCoupon({ type: "fixed", value: 10, perUserLimit: 1 });

  const keys = Array.from({ length: 5 }, () => crypto.randomUUID());
  const results = await Promise.all(
    keys.map((key) =>
      api("POST", "/api/orders", {
        token,
        body: {
          items: [{ productId: product._id, qty: 1 }],
          couponCode: coupon.code,
          idempotencyKey: key,
        },
      })
    )
  );

  const successes = results.filter((r: any) => r.status === 201);
  const failures = results.filter((r: any) => r.status === 400);
  assert.equal(successes.length, 1, `expected 1 success, got ${successes.length}`);
  assert.equal(failures.length, 4, `expected 4 failures, got ${failures.length}`);
  for (const f of failures) {
    assert.match(f.body.message, /per-user usage limit/i);
  }

  const freshCoupon = await Coupon.findById(coupon._id);
  assert.equal(freshCoupon!.usedCount, 1);
  const p = await Product.findById(product._id);
  assert.equal(p!.stock, 99);
});

test("firstOrderOnly: 3 parallel orders by a brand-new user -> exactly 1 succeeds", async () => {
  const { token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  const coupon = await seedCoupon({ type: "fixed", value: 10, firstOrderOnly: true });

  const keys = Array.from({ length: 3 }, () => crypto.randomUUID());
  const results = await Promise.all(
    keys.map((key) =>
      api("POST", "/api/orders", {
        token,
        body: {
          items: [{ productId: product._id, qty: 1 }],
          couponCode: coupon.code,
          idempotencyKey: key,
        },
      })
    )
  );

  const successes = results.filter((r: any) => r.status === 201);
  const failures = results.filter((r: any) => r.status === 400);
  assert.equal(successes.length, 1, `expected 1 success, got ${successes.length}`);
  assert.equal(failures.length, 2, `expected 2 failures, got ${failures.length}`);
  for (const f of failures) {
    assert.match(f.body.message, /first order/i);
  }
});

test("perUserLimit 2: second sequential order succeeds, third fails", async () => {
  const { token } = await seedUser();
  const product = await seedProduct({ price: 200, stock: 100 });
  const coupon = await seedCoupon({ type: "fixed", value: 10, perUserLimit: 2 });

  const first = await api("POST", "/api/orders", {
    token,
    body: {
      items: [{ productId: product._id, qty: 1 }],
      couponCode: coupon.code,
      idempotencyKey: crypto.randomUUID(),
    },
  });
  assert.equal(first.status, 201);

  const second = await api("POST", "/api/orders", {
    token,
    body: {
      items: [{ productId: product._id, qty: 1 }],
      couponCode: coupon.code,
      idempotencyKey: crypto.randomUUID(),
    },
  });
  assert.equal(second.status, 201);

  const third = await api("POST", "/api/orders", {
    token,
    body: {
      items: [{ productId: product._id, qty: 1 }],
      couponCode: coupon.code,
      idempotencyKey: crypto.randomUUID(),
    },
  });
  assert.equal(third.status, 400);
  assert.match(third.body.message, /per-user usage limit/i);

  const freshCoupon = await Coupon.findById(coupon._id);
  assert.equal(freshCoupon!.usedCount, 2);
  const p = await Product.findById(product._id);
  assert.equal(p!.stock, 98);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
