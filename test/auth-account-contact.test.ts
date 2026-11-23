process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";
process.env.PROXY_SHARED_SECRET = process.env.PROXY_SHARED_SECRET || "test_proxy_secret_0123456789abcdef0123";

import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";

import helpers = require("./helpers");
import User = require("../models/User");
import OtpChallenge = require("../models/OtpChallenge");
import { setOtpDeliveryForTests } from "../services/otp";

const { connect, disconnect, api, seedUser } = helpers;

let savedEnv: Record<string, string | undefined>;
let ipCounter = 1;
function nextIp(): Record<string, string> {
  return { "X-Proxy-Secret": process.env.PROXY_SHARED_SECRET as string, "X-Forwarded-For": `10.40.0.${ipCounter++}` };
}

beforeEach(() => {
  savedEnv = { ...process.env };
  delete process.env.AUTHKEY_API_KEY;
  delete process.env.AUTHKEY_OTP_TEMPLATE_ID;
  process.env.NODE_ENV = "test";
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  setOtpDeliveryForTests(null);
});

async function createPhoneUser(phoneInput: string) {
  let captured: string | null = null;
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    captured = code;
    return { ok: true, channel: "console" };
  });
  const r1 = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone: phoneInput } });
  assert.equal(r1.status, 200);
  const code = String(captured);
  const r2 = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone: phoneInput, code, name: "Phone User" } });
  assert.equal(r2.status, 200);
  setOtpDeliveryForTests(null);
  return { token: r2.body.token as string, userId: r2.body.data.id as string, phone: r2.body.data.phone as string };
}

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("a) email user adds phone -> request 200 -> verify -> 200, /me shows phone + verified + phone provider", { concurrency: false }, async () => {
  const { user, token } = await seedUser({ email: `emailuser-${Date.now()}@example.com` });
  void user;
  let captured: string | null = null;
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    captured = code;
    return { ok: true, channel: "console" };
  });
  const phoneInput = "98765 43301";
  const rReq = await api("POST", "/api/auth/me/phone/request", { token, headers: nextIp(), body: { phone: phoneInput } });
  assert.equal(rReq.status, 200);
  const code = String(captured);
  const rVer = await api("POST", "/api/auth/me/phone/verify", { token, headers: nextIp(), body: { phone: phoneInput, code } });
  assert.equal(rVer.status, 200);
  assert.equal(rVer.body.success, true);
  const me = await api("GET", "/api/auth/me", { token, headers: nextIp() });
  assert.equal(me.body.data.isPhoneVerified, true);
  assert.equal(me.body.data.phone, "+919876543301");
  assert.ok((me.body.data.authProviders as string[]).includes("phone"));
  setOtpDeliveryForTests(null);
});

test("b) phone already used by another user -> request 200 but no code delivered and no challenge stored", { concurrency: false }, async () => {
  const { token } = await seedUser({ email: `emailuser2-${Date.now()}@example.com` });
  const otherPhone = "+919876543302";
  await User.create({ name: "Other", phone: otherPhone, isPhoneVerified: true, authProviders: ["phone"] });

  let called = false;
  setOtpDeliveryForTests(async () => {
    called = true;
    return { ok: true, channel: "console" };
  });
  const rReq = await api("POST", "/api/auth/me/phone/request", { token, headers: nextIp(), body: { phone: "98765 43302" } });
  assert.equal(rReq.status, 200);
  assert.equal(called, false);
  const ch = await OtpChallenge.findOne({ phone: otherPhone });
  assert.equal(ch, null);
  setOtpDeliveryForTests(null);
});

test("c) unauthenticated -> 401 on all three routes", { concurrency: false }, async () => {
  const h = nextIp();
  let r = await api("POST", "/api/auth/me/phone/request", { headers: h, body: { phone: "98765 43303" } });
  assert.equal(r.status, 401);
  r = await api("POST", "/api/auth/me/phone/verify", { headers: h, body: { phone: "98765 43303", code: "123456" } });
  assert.equal(r.status, 401);
  r = await api("POST", "/api/auth/me/email", { headers: h, body: { email: "x@example.com" } });
  assert.equal(r.status, 401);
});

test("d) phone-only user adds email -> 200 generic, user has email unverified + hash", { concurrency: false }, async () => {
  const pu = await createPhoneUser("98765 43304");
  const email = `newemail-${Date.now()}@example.com`;
  const r = await api("POST", "/api/auth/me/email", { token: pu.token, headers: nextIp(), body: { email } });
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  const user = await User.findById(pu.userId).select("+emailVerificationHash +isEmailVerified +email");
  assert.equal((user as any).email, email);
  assert.equal((user as any).isEmailVerified, false);
  assert.ok((user as any).emailVerificationHash);
});

test("e) email taken by another user -> 200 generic, caller email unchanged", { concurrency: false }, async () => {
  const pu = await createPhoneUser("98765 43305");
  const takenEmail = `taken-${Date.now()}@example.com`;
  await seedUser({ email: takenEmail });
  const r = await api("POST", "/api/auth/me/email", { token: pu.token, headers: nextIp(), body: { email: takenEmail } });
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  const user = await User.findById(pu.userId).select("+email");
  assert.equal((user as any).email, undefined);
});

test("f) user with verified email calling /me/email -> 409", { concurrency: false }, async () => {
  const { token } = await seedUser({ email: `verified-${Date.now()}@example.com` });
  const r = await api("POST", "/api/auth/me/email", { token, headers: nextIp(), body: { email: `other-${Date.now()}@example.com` } });
  assert.equal(r.status, 409);
  assert.equal(r.body.message, "Your account already has a verified email.");
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
