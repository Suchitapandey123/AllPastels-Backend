process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";

import assert from "node:assert/strict";
import { test } from "node:test";
import jwt from "jsonwebtoken";

import helpers = require("./helpers");
import User = require("../models/User");
import passwordReset = require("../utils/passwordReset");

const { connect, disconnect, api, seedUser } = helpers;
const { generateResetToken, hashResetToken } = passwordReset;

const SECRET = process.env.JWT_SECRET as string;
const ISSUER = "allpastels-api";
const AUDIENCE = "allpastels-app";

function b64url(obj: unknown) {
  return Buffer.from(JSON.stringify(obj))
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function setResetToken(user: any, expiresAt = new Date(Date.now() + 15 * 60 * 1000)) {
  const rawToken = generateResetToken();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        resetPasswordHash: hashResetToken(rawToken),
        resetPasswordExpires: expiresAt,
      },
    }
  );
  return rawToken;
}

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("valid token -> GET /api/auth/me 200", async () => {
  const { token } = await seedUser({ email: `valid-${Date.now()}@example.com` });
  const res = await api("GET", "/api/auth/me", { token });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
});

test("token signed with HS512 (same secret) -> 401", async () => {
  const { user } = await seedUser({ email: `hs512-${Date.now()}@example.com` });
  const bad2 = jwt.sign(
    { emailVerified: true, tv: 0 },
    SECRET,
    { algorithm: "HS512", issuer: ISSUER, audience: AUDIENCE, expiresIn: "1h", subject: String(user._id) }
  );
  const res = await api("GET", "/api/auth/me", { token: bad2 });
  assert.equal(res.status, 401);
});

test("token with alg none (unsigned) -> 401", async () => {
  const { user } = await seedUser({ email: `none-${Date.now()}@example.com` });
  const header = b64url({ alg: "none", typ: "JWT" });
  const payload = b64url({
    sub: String(user._id),
    emailVerified: true,
    tv: 0,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const bad = `${header}.${payload}.`;
  const res = await api("GET", "/api/auth/me", { token: bad });
  assert.equal(res.status, 401);
});

test("token with wrong audience -> 401", async () => {
  const { user } = await seedUser({ email: `waud-${Date.now()}@example.com` });
  const bad = jwt.sign(
    { emailVerified: true, tv: 0 },
    SECRET,
    { algorithm: "HS256", issuer: ISSUER, audience: "wrong-audience", expiresIn: "1h", subject: String(user._id) }
  );
  const res = await api("GET", "/api/auth/me", { token: bad });
  assert.equal(res.status, 401);
});

test("token with wrong issuer -> 401", async () => {
  const { user } = await seedUser({ email: `wiss-${Date.now()}@example.com` });
  const bad = jwt.sign(
    { emailVerified: true, tv: 0 },
    SECRET,
    { algorithm: "HS256", issuer: "wrong-issuer", audience: AUDIENCE, expiresIn: "1h", subject: String(user._id) }
  );
  const res = await api("GET", "/api/auth/me", { token: bad });
  assert.equal(res.status, 401);
});

test("token without tv claim (old format) -> 401", async () => {
  const { user } = await seedUser({ email: `oldfmt-${Date.now()}@example.com` });
  const bad = jwt.sign({ sub: String(user._id), emailVerified: true }, SECRET);
  const res = await api("GET", "/api/auth/me", { token: bad });
  assert.equal(res.status, 401);
});

test("after reset-password succeeds, OLD token -> 401", async () => {
  const { user, token: oldToken } = await seedUser({ email: `reset-${Date.now()}@example.com` });
  const rawToken = await setResetToken(user);
  const res = await api("POST", "/api/auth/reset-password", {
    body: { token: rawToken, newPassword: "N3wPastel!456" },
  });
  assert.equal(res.status, 200);
  const me = await api("GET", "/api/auth/me", { token: oldToken });
  assert.equal(me.status, 401);
});

test("user deleted from DB -> its token -> 401", async () => {
  const { user, token } = await seedUser({ email: `deleted-${Date.now()}@example.com` });
  await User.deleteOne({ _id: user._id });
  const res = await api("GET", "/api/auth/me", { token });
  assert.equal(res.status, 401);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
