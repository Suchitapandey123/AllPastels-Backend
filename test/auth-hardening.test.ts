process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";

import assert from "node:assert/strict";
import { test } from "node:test";
import bcrypt from "bcryptjs";

import helpers = require("./helpers");
import User = require("../models/User");
import tokensModule = require("../services/auth/tokens");

const { connect, disconnect, api, seedUser } = helpers;
const tokens = tokensModule;

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("register existing email -> 201, same body keys, no second user", async () => {
  const email = `regdup-${Date.now()}@example.com`;
  const first = await api("POST", "/api/auth/register", {
    body: { name: "Test User", email, password: "Str0ngPass!123" },
  });
  assert.equal(first.status, 201);
  const before = await User.countDocuments({ email });
  const second = await api("POST", "/api/auth/register", {
    body: { name: "Test User", email, password: "Str0ngPass!123" },
  });
  assert.equal(second.status, 201);
  assert.deepEqual(Object.keys(second.body).sort(), Object.keys(first.body).sort());
  const after = await User.countDocuments({ email });
  assert.equal(after, before);
  assert.equal(after, 1);
});

test("new user's passwordHash uses cost 12", async () => {
  const email = `cost12-${Date.now()}@example.com`;
  const res = await api("POST", "/api/auth/register", {
    body: { name: "Test User", email, password: "Str0ngPass!123" },
  });
  assert.equal(res.status, 201);
  const user = await User.findOne({ email }).select("+passwordHash");
  assert.equal(bcrypt.getRounds(user!.passwordHash as string), 12);
});

test("login unknown email -> 401 Invalid credentials", async () => {
  const res = await api("POST", "/api/auth/login", {
    body: { email: `unknown-${Date.now()}@example.com`, password: "Str0ngPass!123" },
  });
  assert.equal(res.status, 401);
  assert.equal(res.body.message, "Invalid credentials");
});

test("11th login attempt for same email within window -> 429 JSON", async () => {
  const email = `ratelimit-${Date.now()}@example.com`;
  let last: any = null;
  for (let i = 0; i < 11; i++) {
    last = await api("POST", "/api/auth/login", {
      body: { email, password: "Str0ngPass!123" },
    });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.success, false);
});

test("admin login: non-admin -> 401; admin -> 200 and token works", async () => {
  const { user: nonAdmin } = await seedUser({ email: `nonadmin-${Date.now()}@example.com` });
  const bad = await api("POST", "/api/auth/admin/login", {
    body: { email: nonAdmin.email, password: "Str0ngPass!123" },
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.message, "Invalid credentials");

  const { user: admin } = await seedUser({ email: `admin-${Date.now()}@example.com`, admin: true });
  const good = await api("POST", "/api/auth/admin/login", {
    body: { email: admin.email, password: "Str0ngPass!123" },
  });
  assert.equal(good.status, 200);
  assert.ok(good.body.token);
  const orders = await api("GET", "/api/orders", { token: good.body.token });
  assert.equal(orders.status, 200);
});

test("customer (app) token of admin user on GET /api/orders -> 403 Admin session required", async () => {
  const { user } = await seedUser({ email: `adminapp-${Date.now()}@example.com`, admin: true });
  const appToken = tokens.signAccessToken({
    userId: String(user._id),
    emailVerified: true,
    tokenVersion: 0,
    audience: "app",
  });
  const res = await api("GET", "/api/orders", { token: appToken });
  assert.equal(res.status, 403);
  assert.equal(res.body.message, "Admin session required");
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
