process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";
process.env.PROXY_SHARED_SECRET = "a".repeat(32);

import assert from "node:assert/strict";
import { test } from "node:test";

import { clientIp } from "../middleware/clientIp";
import app = require("../server");

let server: any;
let base: string;

test("clientIp: correct secret + XFF returns first IP", () => {
  const req = {
    headers: { "x-proxy-secret": "a".repeat(32), "x-forwarded-for": "203.0.113.5, 10.0.0.1" },
    ip: "10.9.9.9",
    socket: {},
  };
  assert.equal(clientIp(req as any), "203.0.113.5");
});

test("clientIp: wrong secret returns req.ip", () => {
  const req = {
    headers: { "x-proxy-secret": "b".repeat(32), "x-forwarded-for": "203.0.113.5, 10.0.0.1" },
    ip: "10.9.9.9",
    socket: {},
  };
  assert.equal(clientIp(req as any), "10.9.9.9");
});

test("clientIp: missing secret env returns req.ip", () => {
  const saved = process.env.PROXY_SHARED_SECRET;
  delete process.env.PROXY_SHARED_SECRET;
  try {
    const req = {
      headers: { "x-proxy-secret": "a".repeat(32), "x-forwarded-for": "203.0.113.5, 10.0.0.1" },
      ip: "10.9.9.9",
      socket: {},
    };
    assert.equal(clientIp(req as any), "10.9.9.9");
  } finally {
    process.env.PROXY_SHARED_SECRET = saved;
  }
});

test("clientIp: XFF garbage returns req.ip", () => {
  const req = {
    headers: { "x-proxy-secret": "a".repeat(32), "x-forwarded-for": "not-an-ip" },
    ip: "10.9.9.9",
    socket: {},
  };
  assert.equal(clientIp(req as any), "10.9.9.9");
});

test("setup: start server", { concurrency: false }, async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test("malformed JSON POST /api/auth/login -> 400", async () => {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{bad",
  });
  const text = await res.text();
  assert.equal(res.status, 400);
  assert.ok(!text.includes("at "), "response must not contain stack text");
  const json = JSON.parse(text);
  assert.deepEqual(json, { success: false, message: "Malformed JSON body" });
});

test("GET /api/does-not-exist -> 404", async () => {
  const res = await fetch(`${base}/api/does-not-exist`);
  const json = await res.json();
  assert.equal(res.status, 404);
  assert.deepEqual(json, { success: false, message: "Not found" });
});

test("teardown: close server", { concurrency: false }, async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});
