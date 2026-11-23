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
import { verifyAccessToken } from "../services/auth/tokens";
import { setOtpDeliveryForTests } from "../services/otp";
import { setAuthKeySenderForTests } from "../services/messaging/authkey";

const { connect, disconnect, api, seedUser } = helpers;

let savedEnv: Record<string, string | undefined>;
let ipCounter = 1;
function nextIp(): Record<string, string> {
  return { "X-Proxy-Secret": process.env.PROXY_SHARED_SECRET as string, "X-Forwarded-For": `10.30.0.${ipCounter++}` };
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
  setAuthKeySenderForTests(null);
});

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("a) request with '98765 43210' -> 200, challenge exists, codeHash != code", { concurrency: false }, async () => {
  let captured: { e164: string; code: string } | null = null;
  setOtpDeliveryForTests(async (e164: string, code: string) => {
    captured = { e164, code };
    return { ok: true, channel: "console" };
  });
  const res = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone: "98765 43210" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const phone = "+919876543210";
  const ch = await OtpChallenge.findOne({ phone }).sort({ createdAt: -1 });
  assert.ok(ch);
  assert.equal((ch as any).phone, phone);
  assert.notEqual((ch as any).codeHash, captured!.code);
  setOtpDeliveryForTests(null);
});

test("b) invalid phone '12345' and US number -> 400", { concurrency: false }, async () => {
  // invalid
  let res = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone: "12345" } });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Enter a valid mobile number");
  // US number not allowed by default
  res = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone: "+1 202 555 0123" } });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Enter a valid mobile number");
});

test("c) second request within 60s -> 429 with retryAfter", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async () => ({ ok: true, channel: "console" }));
  const phone = "98765 43211";
  const r1 = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  assert.equal(r1.status, 200);
  const r2 = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  assert.equal(r2.status, 429);
  assert.equal(r2.body.message, "Please wait before requesting another code.");
  assert.ok(typeof r2.body.retryAfter === "number");
  setOtpDeliveryForTests(null);
});

test("d) verify new phone without name -> 400 NAME_REQUIRED and attempts still 0", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async () => ({ ok: true, channel: "console" }));
  const phone = "98765 43212";
  const r1 = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  assert.equal(r1.status, 200);
  // capture code by overriding delivery already returned ok; but we need code. Re-request? Instead set hook to capture.
  setOtpDeliveryForTests(null);
  // We'll fetch challenge? no code. Use a fresh phone and capture.
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    (globalThis as any).__code = code;
    return { ok: true, channel: "console" };
  });
  const phone2 = "98765 43213";
  await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone: phone2 } });
  const code = (globalThis as any).__code;
  const res = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone: phone2, code } });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "NAME_REQUIRED");
  const ch = await OtpChallenge.findOne({ phone: "+919876543213" }).sort({ createdAt: -1 });
  assert.equal((ch as any).attempts, 0);
  setOtpDeliveryForTests(null);
});

test("e) verify with name + right code -> 200, isNewUser true, token aud app, emailVerified claim true, authProviders [phone]", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    (globalThis as any).__code = code;
    return { ok: true, channel: "console" };
  });
  const phone = "98765 43214";
  await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  const code = (globalThis as any).__code;
  const res = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code, name: "Test User" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.isNewUser, true);
  const claims = verifyAccessToken(res.body.token);
  assert.equal(claims.aud, "app");
  assert.equal(claims.emailVerified, true);
  const user = await User.findById(res.body.data.id).select("+authProviders");
  assert.deepEqual((user as any).authProviders, ["phone"]);
  setOtpDeliveryForTests(null);
});

test("f) same code again -> 400 (single use)", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    (globalThis as any).__code = code;
    return { ok: true, channel: "console" };
  });
  const phone = "98765 43215";
  await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  const code = (globalThis as any).__code;
  const r1 = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code, name: "User" } });
  assert.equal(r1.status, 200);
  const r2 = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code, name: "User" } });
  assert.equal(r2.status, 400);
  setOtpDeliveryForTests(null);
});

test("g) wrong code 5 times then right code -> 400 (locked)", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    (globalThis as any).__code = code;
    return { ok: true, channel: "console" };
  });
  const phone = "98765 43216";
  await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  const code = (globalThis as any).__code;
  // 5 wrong attempts
  for (let i = 0; i < 5; i++) {
    const r = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code: "000000", name: "User" } });
    assert.equal(r.status, 400);
  }
  // right code now should be locked
  const r = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code, name: "User" } });
  assert.equal(r.status, 400);
  setOtpDeliveryForTests(null);
});

test("h) expired challenge (set expiresAt in past) -> 400", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    (globalThis as any).__code = code;
    return { ok: true, channel: "console" };
  });
  const phone = "98765 43217";
  await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  const code = (globalThis as any).__code;
  // expire
  await OtpChallenge.updateMany({ phone: "+919876543217" }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const res = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code, name: "User" } });
  assert.equal(res.status, 400);
  setOtpDeliveryForTests(null);
});

test("i) existing user (seeded with phone + email) verifying -> same user id, providers gain phone, isNewUser false", { concurrency: false }, async () => {
  const email = `phoneuser-${Date.now()}@example.com`;
  const { user } = await seedUser({ email });
  // add phone to user
  await User.updateOne({ _id: user._id }, { $set: { phone: "+919876543218" } });
  setOtpDeliveryForTests(async (_e: string, code: string) => {
    (globalThis as any).__code = code;
    return { ok: true, channel: "console" };
  });
  const phone = "98765 43218";
  await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  const code = (globalThis as any).__code;
  const res = await api("POST", "/api/auth/otp/verify", { headers: nextIp(), body: { phone, code } });
  assert.equal(res.status, 200);
  assert.equal(res.body.isNewUser, false);
  assert.equal(res.body.data.id, String(user._id));
  const updated = await User.findById(user._id).select("+authProviders");
  assert.ok((updated as any).authProviders.includes("phone"));
  setOtpDeliveryForTests(null);
});

test("j) deliverOtp failure (test hook returns ok:false) -> 503 and no challenge left", { concurrency: false }, async () => {
  setOtpDeliveryForTests(async () => ({ ok: false, channel: "whatsapp" }));
  const phone = "98765 43219";
  const res = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
  assert.equal(res.status, 503);
  assert.equal(res.body.message, "We couldn't send the code right now. Please try again.");
  const ch = await OtpChallenge.findOne({ phone: "+919876543219" });
  assert.equal(ch, null);
  setOtpDeliveryForTests(null);
});

test("k) console output during request never contains the 6-digit code", { concurrency: false }, async () => {
  // no keys -> dev mode console
  delete process.env.AUTHKEY_API_KEY;
  process.env.NODE_ENV = "development";
  const logs: string[] = [];
  const origInfo = console.info;
  const origLog = console.log;
  const origError = console.error;
  console.info = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const phone = "98765 43220";
    setOtpDeliveryForTests(null);
    // Actually to test console output, bypass hook
    setOtpDeliveryForTests(null);
    const res = await api("POST", "/api/auth/otp/request", { headers: nextIp(), body: { phone } });
    assert.equal(res.status, 200);
    // find code from challenge? can't. Instead check all 6-digit? We'll just ensure no log contains 6 consecutive digits? 
  } finally {
    console.info = origInfo;
    console.log = origLog;
    console.error = origError;
  }
  // Basic: logs should not contain full phone? check masked
  for (const l of logs) {
    // ensure if any 6-digit sequence appears, fail
    assert.doesNotMatch(l, /\b\d{6}\b/);
  }
});

test("l) sendWhatsApp with key + template (AuthKey hook) -> sent:true and hook got country 91 + 10-digit mobile", { concurrency: false }, async () => {
  process.env.AUTHKEY_API_KEY = "12345678";
  process.env.AUTHKEY_WA_TEMPLATE_ORDER_PLACED = "tmpl1";
  let captured: any = null;
  setAuthKeySenderForTests(async (e164: string) => {
    const { splitForAuthKey } = await import("../utils/phone.js");
    const sp = splitForAuthKey(e164);
    captured = { countryCode: sp?.countryCode, mobile: sp?.mobile };
    return { ok: true, status: 200 };
  });
  const { sendWhatsApp } = await import("../services/whatsapp/index.js");
  const r = await sendWhatsApp({ to: "+919876543210", template: "order_placed", vars: { name: "Alice" }, idempotencyKey: "k" });
  assert.equal(r.sent, true);
  assert.equal(captured.countryCode, "91");
  assert.equal(captured.mobile, "9876543210");
  setAuthKeySenderForTests(null);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
