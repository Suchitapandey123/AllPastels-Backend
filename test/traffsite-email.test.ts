import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import traffsite = require("../services/email/traffsite");
import mailer = require("../utils/mailer");

const { sendEmail, EmailSendError } = traffsite;
const { sendOrderConfirmationEmail } = mailer;

let savedEnv: Record<string, string | undefined>;
let savedFetch: typeof fetch;

beforeEach(() => {
  savedEnv = { ...process.env };
  savedFetch = globalThis.fetch;
  process.env.TRAFFSITE_API_KEY = "test-api-key-123456";
  process.env.TRAFFSITE_FROM = "orders@allpastels.com";
  process.env.TRAFFSITE_FROM_NAME = "AllPastels";
  process.env.TRAFFSITE_DOMAIN = "allpastels.com";
  process.env.TRAFFSITE_API_URL = "https://api.traffsite.com";
  process.env.FRONTEND_URL = "http://localhost:3000";
  delete process.env.ORDER_EMAILS_DISABLED;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  globalThis.fetch = savedFetch;
});

test("a) success posts to /v1/send with correct headers and body", async () => {
  let captured: { url: string; init: RequestInit } | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(url), init: init ?? {} };
    return new Response(JSON.stringify({ messageId: "msg-1", status: "queued", deduped: false }), {
      status: 202,
    });
  }) as typeof fetch;

  const res = await sendEmail({
    to: "a@b.com",
    subject: "s",
    html: "<p>h</p>",
    text: "t",
    idempotencyKey: "key-1",
  });

  assert.equal(res.messageId, "msg-1");
  assert.equal(res.deduped, false);
  assert.ok(captured);
  assert.ok(captured!.url.endsWith("/v1/send"));
  assert.equal(captured!.init.method, "POST");
  const headers = captured!.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer test-api-key-123456");
  assert.equal(headers["Idempotency-Key"], "key-1");

  const body = JSON.parse(captured!.init.body as string);
  assert.equal(body.to, "a@b.com");
  assert.equal(body.from, "orders@allpastels.com");
  assert.equal(body.fromName, "AllPastels");
  assert.equal(body.subject, "s");
  assert.equal(body.html, "<p>h</p>");
  assert.equal(body.body, "t");
  assert.equal(body.domain, "allpastels.com");
});

test("b) 403 FROM_DOMAIN_NOT_VERIFIED throws and fetch called once", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: "FROM_DOMAIN_NOT_VERIFIED", retryable: false }), {
      status: 403,
    });
  }) as typeof fetch;

  await assert.rejects(
    sendEmail({ to: "a@b.com", subject: "s", html: "h", text: "t", idempotencyKey: "k" }),
    (err: unknown) => {
      assert.ok(err instanceof EmailSendError);
      assert.equal((err as { code: string }).code, "FROM_DOMAIN_NOT_VERIFIED");
      return true;
    }
  );
  assert.equal(calls, 1);
});

test("c) 503 retryable then 202 succeeds with same key", async () => {
  let calls = 0;
  const keys: string[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    keys.push((init?.headers as Record<string, string>)?.["Idempotency-Key"] ?? "");
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "X", retryable: true }), { status: 503 });
    }
    return new Response(JSON.stringify({ messageId: "m2", status: "queued", deduped: true }), {
      status: 202,
    });
  }) as typeof fetch;

  const res = await sendEmail({
    to: "a@b.com",
    subject: "s",
    html: "h",
    text: "t",
    idempotencyKey: "same-key",
  });
  assert.equal(res.messageId, "m2");
  assert.equal(calls, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(keys[0], "same-key");
});

test("d) fetch throws -> NETWORK_ERROR after 2 attempts", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("boom");
  }) as typeof fetch;

  await assert.rejects(
    sendEmail({ to: "a@b.com", subject: "s", html: "h", text: "t", idempotencyKey: "k" }),
    (err: unknown) => {
      assert.ok(err instanceof EmailSendError);
      assert.equal((err as { code: string }).code, "NETWORK_ERROR");
      return true;
    }
  );
  assert.equal(calls, 2);
});

test("e) fromName with special chars is sanitised", async () => {
  process.env.TRAFFSITE_FROM_NAME = `<"x">\n`;
  let capturedBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init?.body as string);
    return new Response(JSON.stringify({ messageId: "m", status: "queued", deduped: false }), {
      status: 202,
    });
  }) as typeof fetch;

  await sendEmail({ to: "a@b.com", subject: "s", html: "h", text: "t", idempotencyKey: "k" });
  assert.ok(capturedBody);
  assert.equal(capturedBody!.fromName, "x");
});

test("f) error message / console output never contains API key", async () => {
  const logs: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };

  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ code: "NOPE", retryable: false }), { status: 400 });
  }) as typeof fetch;

  let thrown: unknown;
  try {
    await sendEmail({ to: "a@b.com", subject: "s", html: "h", text: "t", idempotencyKey: "k" });
  } catch (err) {
    thrown = err;
  }
  console.error = origError;

  const key = process.env.TRAFFSITE_API_KEY as string;
  const logText = JSON.stringify(logs);
  assert.ok(!logText.includes(key));
  assert.ok(thrown instanceof EmailSendError);
  assert.ok(!(thrown as Error).message.includes(key));
});

test("g) sendOrderConfirmationEmail uses order-confirm idempotency key and returns error on 402", async () => {
  let calls = 0;
  let capturedKey: string | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    capturedKey = (init?.headers as Record<string, string>)?.["Idempotency-Key"];
    return new Response(JSON.stringify({ code: "INSUFFICIENT_CREDITS", retryable: false }), {
      status: 402,
    });
  }) as typeof fetch;

  const order = { orderNumber: "ORD-123", customerEmail: "c@example.com" };
  const result = await sendOrderConfirmationEmail({
    order,
    items: [],
    customerName: "Test",
    to: "c@example.com",
  });

  assert.equal(calls, 1);
  assert.equal(capturedKey, "order-confirm-ORD-123");
  assert.equal(result.sent, false);
  assert.equal(result.error, "INSUFFICIENT_CREDITS");
});
