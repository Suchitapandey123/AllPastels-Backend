process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";

import assert from "node:assert/strict";
import { test } from "node:test";

import helpers = require("./helpers");
import User = require("../models/User");
import phone = require("../utils/phone");
import tokens = require("../services/auth/tokens");

const { connect, disconnect } = helpers;

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
  await User.syncIndexes();
});

test("user model: phone-only / email-only / neither", async () => {
  const p = await User.create({ name: "PhoneOnly", phone: "+919876543210" });
  assert.ok(p._id);
  const e = await User.create({ name: "EmailOnly", email: `emailonly-${Date.now()}@example.com` });
  assert.ok(e._id);
  await assert.rejects(
    () => User.create({ name: "Neither" }),
    (err: any) => String(err?.message || "").includes("Email or phone is required")
  );
});

test("user model: unique indexes are partial", async () => {
  const email = `dup-${Date.now()}@example.com`;
  await User.create({ name: "A", email });
  await assert.rejects(
    () => User.create({ name: "B", email }),
    (err: any) => err?.code === 11000
  );

  const phoneNumber = "+919999999999";
  await User.create({ name: "C", phone: phoneNumber });
  await assert.rejects(
    () => User.create({ name: "D", phone: phoneNumber }),
    (err: any) => err?.code === 11000
  );

  const u1 = await User.create({ name: "E1", email: `np1-${Date.now()}@example.com` });
  const u2 = await User.create({ name: "E2", email: `np2-${Date.now()}@example.com` });
  assert.ok(u1._id && u2._id);

  const g1 = await User.create({ name: "G1", email: `ng1-${Date.now()}@example.com` });
  const g2 = await User.create({ name: "G2", email: `ng2-${Date.now()}@example.com` });
  assert.ok(g1._id && g2._id);
});

test("normalizePhone", async () => {
  assert.equal(phone.normalizePhone("+91 98765 43210"), "+919876543210");
  assert.equal(phone.normalizePhone("9876543210"), "+919876543210");
  assert.equal(phone.normalizePhone("+1 202 555 0123"), null);

  process.env.OTP_ALLOWED_COUNTRIES = "IN,US";
  assert.equal(phone.normalizePhone("+1 202 555 0123"), "+12025550123");
  delete process.env.OTP_ALLOWED_COUNTRIES;

  assert.equal(phone.normalizePhone("12345"), null);
  assert.equal(phone.normalizePhone(undefined), null);
});

test("splitForAuthKey", async () => {
  assert.deepEqual(phone.splitForAuthKey("+919876543210"), {
    countryCode: "91",
    mobile: "9876543210",
  });
});

test("issueSession for phone-verified user", async () => {
  const user = await User.create({
    name: "PhoneVerified",
    phone: "+919123456789",
    isPhoneVerified: true,
  });
  const token = tokens.issueSession(user);
  const claims = tokens.verifyAccessToken(token);
  assert.equal(claims.emailVerified, true);
  assert.equal(claims.aud, "app");
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
