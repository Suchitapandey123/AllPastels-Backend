process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";

import assert from "node:assert/strict";
import { test } from "node:test";

import helpers = require("./helpers");
import mailer = require("../utils/mailer");
import tokenMod = require("../utils/orderLookupToken");

const { connect, disconnect, api, seedUser, seedProduct, seedCart, validAddress } = helpers;
const { signOrderLookup, verifyOrderLookup, ORDER_LOOKUP_TOKEN_RE } = tokenMod;
const { buildOrderLink } = mailer;

test("setup: connect", { concurrency: false }, async () => {
  await connect();
});

test("a) sign->verify ok", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signOrderLookup("AP-00001", "a@b.com", now);
  assert.ok(token);
  assert.equal(verifyOrderLookup(token, "AP-00001", "a@b.com", now), true);
});

test("b) tampered mac fails", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signOrderLookup("AP-00001", "a@b.com", now) as string;
  const tampered = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
  assert.equal(verifyOrderLookup(tampered, "AP-00001", "a@b.com", now), false);
});

test("c) other orderNumber fails", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signOrderLookup("AP-00001", "a@b.com", now) as string;
  assert.equal(verifyOrderLookup(token, "AP-00002", "a@b.com", now), false);
});

test("d) other email fails", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signOrderLookup("AP-00001", "a@b.com", now) as string;
  assert.equal(verifyOrderLookup(token, "AP-00001", "c@d.com", now), false);
});

test("e) expired fails", () => {
  const now = Math.floor(Date.now() / 1000);
  const ttl = 30 * 24 * 60 * 60;
  const oldNow = now - ttl - 10;
  const token = signOrderLookup("AP-00001", "a@b.com", oldNow) as string;
  assert.ok(token);
  assert.equal(verifyOrderLookup(token, "AP-00001", "a@b.com", now), false);
  assert.equal(verifyOrderLookup(token, "AP-00001", "a@b.com", oldNow), true);
});

test("f) malformed tokens fail without throwing", () => {
  for (const t of [42, null, "", "abc", "123.short"]) {
    assert.equal(verifyOrderLookup(t, "AP-00001", "a@b.com"), false);
  }
  assert.equal(ORDER_LOOKUP_TOKEN_RE.test("123.short"), false);
});

test("g) API guest order lookup", { concurrency: false }, async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  const body = {
    items: [{ productId: product._id, qty: 1 }],
    customerEmail: "guest@example.com",
    shippingAddress: validAddress(),
  };
  const created = await api("POST", "/api/orders", { body });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(created.body.lookupToken, JSON.stringify(created.body));
  const orderNumber = created.body.data.orderNumber;
  const lookupToken = created.body.lookupToken;

  const res = await api("POST", "/api/orders/lookup", {
    body: { orderNumber, token: lookupToken },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.orderNumber, orderNumber);

  const tampered = lookupToken.slice(0, -1) + (lookupToken.endsWith("a") ? "b" : "a");
  const bad = await api("POST", "/api/orders/lookup", {
    body: { orderNumber, token: tampered },
  });
  assert.equal(bad.status, 404, JSON.stringify(bad.body));
  assert.equal(bad.body.message, "Order not found");

  // account order -> 404
  const user = await seedUser();
  const product2 = await seedProduct({ price: 100, stock: 10 });
  await seedCart(user.user._id, [{ productId: product2._id, qty: 1 }]);
  const acctCreated = await api("POST", "/api/orders/checkout", {
    token: user.token,
    body: { shippingAddress: validAddress() },
  });
  assert.equal(acctCreated.status, 201, JSON.stringify(acctCreated.body));
  const acctOrderNumber = acctCreated.body.data.orderNumber;
  const acctRes = await api("POST", "/api/orders/lookup", {
    body: { orderNumber: acctOrderNumber, token: lookupToken },
  });
  assert.equal(acctRes.status, 404, JSON.stringify(acctRes.body));
});

test("h) buildOrderLink", () => {
  const link = buildOrderLink("AP-00001", "a@b.com");
  assert.ok(link.includes("?t="), link);
  assert.ok(!link.includes("a%40b.com"), link);
  assert.ok(!link.includes("a@b.com"), link);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
