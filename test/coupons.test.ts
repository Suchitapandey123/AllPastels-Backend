import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, disconnect, api, seedUser, seedCoupon } from "./helpers";
import Coupon = require("../models/Coupon");

let admin: any;
let couponPercent: any;
let couponFixed: any;

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
  couponPercent = await seedCoupon({ type: "percent", value: 50 });
  couponFixed = await seedCoupon({ type: "fixed", value: 500 });
});

test("M5: percent coupon value 150 via update is rejected and unchanged", async () => {
  const before = await Coupon.findById(couponPercent._id).lean();
  const res = await api("PUT", `/api/coupons/${couponPercent._id}`, {
    token: admin.token,
    body: { value: 150 },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "percent coupon value must be between 0 and 100");
  const after = await Coupon.findById(couponPercent._id).lean();
  assert.equal(after!.value, before!.value);
});

test("M5: fixed coupon switched to percent keeps high value rejected", async () => {
  const before = await Coupon.findById(couponFixed._id).lean();
  const res = await api("PUT", `/api/coupons/${couponFixed._id}`, {
    token: admin.token,
    body: { type: "percent" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "percent coupon value must be between 0 and 100");
  const after = await Coupon.findById(couponFixed._id).lean();
  assert.equal(after!.type, before!.type);
});

test("PUT value 80 on a percent coupon succeeds", async () => {
  const res = await api("PUT", `/api/coupons/${couponPercent._id}`, {
    token: admin.token,
    body: { value: 80 },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.value, 80);
});

test("L7: paginated list returns total and one item", async () => {
  const res = await api("GET", "/api/coupons?page=1&limit=1", { token: admin.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.total, 2);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.count, 1);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
