import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { toE164, sendWhatsApp } from "../services/whatsapp";
import { setAuthKeySenderForTests } from "../services/messaging/authkey";
import { isEnabled } from "../config/notifications";

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = { ...process.env };
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

test("toE164 cases", () => {
  assert.equal(toE164("+91 98765 43210"), "+919876543210");
  assert.equal(toE164("9876543210"), "+919876543210");
  assert.equal(toE164("09876543210"), "+919876543210");
  assert.equal(toE164("+447911123456"), "+447911123456");
  assert.equal(toE164("12345"), null);
  assert.equal(toE164(""), null);
  assert.equal(toE164(undefined), null);
  assert.equal(toE164("abc"), null);
});

test("sendWhatsApp skipped reasons", async () => {
  const phone = "+919876543210";
  const logs: string[] = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    // no key
    delete process.env.AUTHKEY_API_KEY;
    delete process.env.AUTHKEY_WA_TEMPLATE_ORDER_PLACED;
    let r = await sendWhatsApp({
      to: phone,
      template: "order_placed",
      vars: { name: "Alice" },
      idempotencyKey: "k1",
    });
    assert.equal(r.sent, false);
    assert.equal(r.skipped, true);
    assert.equal(r.reason, "whatsapp_not_configured");

    // key but no template
    process.env.AUTHKEY_API_KEY = "12345678";
    r = await sendWhatsApp({
      to: phone,
      template: "order_placed",
      vars: { name: "Alice" },
      idempotencyKey: "k2",
    });
    assert.equal(r.reason, "template_not_configured");

    // both
    process.env.AUTHKEY_WA_TEMPLATE_ORDER_PLACED = "tmpl1";
    setAuthKeySenderForTests(async () => ({ ok: true, status: 200 }));
    r = await sendWhatsApp({
      to: phone,
      template: "order_placed",
      vars: { name: "Alice" },
      idempotencyKey: "k3",
    });
    assert.equal(r.sent, true);
    setAuthKeySenderForTests(null);
  } finally {
    console.error = origError;
    console.log = origLog;
  }

  // none of the captured logs contain the phone number
  for (const l of logs) {
    assert.doesNotMatch(l, /9876543210/);
    assert.doesNotMatch(l, /\+919876543210/);
  }
});

test("isEnabled default false for customerWhatsApp", () => {
  assert.equal(isEnabled("order.created", "customerWhatsApp"), false);
});
