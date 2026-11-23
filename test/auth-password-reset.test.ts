process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_secret_0123456789abcdef";
// Keep the suite offline: no SMTP transport is created, so the deferred-delivery
// branch is exercised and no real reset email can leave the machine.
process.env.TRAFFSITE_API_KEY = "";
process.env.FRONTEND_URL = "http://localhost:3000";
process.env.PASSWORD_RESET_TTL_MINUTES = "15";

import assert from "node:assert/strict";
import { test } from "node:test";
import bcrypt from "bcryptjs";

import helpers = require("./helpers");
import User = require("../models/User");
import passwordReset = require("../utils/passwordReset");
import mailer = require("../utils/mailer");

const { connect, disconnect, api, seedUser } = helpers;
const { generateResetToken, hashResetToken } = passwordReset;
const { buildPasswordResetLink } = mailer;

const OLD_PASSWORD = "Str0ngPass!123";
const NEW_PASSWORD = "N3wPastel!456";
const TTL_MS = 15 * 60 * 1000;

async function setResetToken(user: any, expiresAt = new Date(Date.now() + TTL_MS)) {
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

test("reset link points at the frontend reset page and encodes the token", () => {
  assert.equal(
    buildPasswordResetLink("a b+c"),
    "http://localhost:3000/reset-password?token=a%20b%2Bc"
  );
});

test("forgot-password: known email stores a hashed, expiring token", async () => {
  const { user } = await seedUser({ email: `forgot-known-${Date.now()}@example.com` });

  const res = await api("POST", "/api/auth/forgot-password", {
    body: { email: user.email },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.emailSent, false); // SMTP deliberately disabled in tests
  assert.match(res.body.message, /currently deferred/i);

  const fresh = await User.findById(user._id).select(
    "+resetPasswordHash +resetPasswordExpires"
  );
  assert.match(fresh!.resetPasswordHash as string, /^[a-f0-9]{64}$/);
  const remaining = new Date(fresh!.resetPasswordExpires as any).getTime() - Date.now();
  assert.ok(remaining > TTL_MS - 5000, `expiry too short: ${remaining}`);
  assert.ok(remaining <= TTL_MS, `expiry too long: ${remaining}`);
});

test("forgot-password: unknown email returns the same generic success", async () => {
  const before = await User.countDocuments();
  const res = await api("POST", "/api/auth/forgot-password", {
    body: { email: `nobody-${Date.now()}@example.com` },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.emailSent, false);
  assert.match(res.body.message, /currently deferred/i);
  assert.equal(await User.countDocuments(), before);
});

test("forgot-password: invalid email is rejected", async () => {
  const res = await api("POST", "/api/auth/forgot-password", {
    body: { email: "not-an-email" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.success, false);
});

test("reset-password: valid token sets the new password and is single-use", async () => {
  const { user } = await seedUser({ email: `reset-valid-${Date.now()}@example.com` });
  const rawToken = await setResetToken(user);

  const res = await api("POST", "/api/auth/reset-password", {
    body: { token: rawToken, newPassword: NEW_PASSWORD },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);

  const fresh = await User.findById(user._id).select(
    "+passwordHash +resetPasswordHash +resetPasswordExpires"
  );
  assert.equal(fresh!.resetPasswordHash, null);
  assert.equal(fresh!.resetPasswordExpires, null);
  assert.ok(await bcrypt.compare(NEW_PASSWORD, fresh!.passwordHash as string));

  const login = await api("POST", "/api/auth/login", {
    body: { email: user.email, password: NEW_PASSWORD },
  });
  assert.equal(login.status, 200);

  const oldLogin = await api("POST", "/api/auth/login", {
    body: { email: user.email, password: OLD_PASSWORD },
  });
  assert.equal(oldLogin.status, 401);

  const reuse = await api("POST", "/api/auth/reset-password", {
    body: { token: rawToken, newPassword: "Another!Pass789" },
  });
  assert.equal(reuse.status, 400);
  assert.match(reuse.body.message, /invalid or expired/i);
});

test("reset-password: expired token is rejected and password unchanged", async () => {
  const { user } = await seedUser({ email: `reset-expired-${Date.now()}@example.com` });
  const rawToken = await setResetToken(user, new Date(Date.now() - 1000));

  const res = await api("POST", "/api/auth/reset-password", {
    body: { token: rawToken, newPassword: NEW_PASSWORD },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /invalid or expired/i);

  const fresh = await User.findById(user._id).select("+passwordHash");
  assert.ok(await bcrypt.compare(OLD_PASSWORD, fresh!.passwordHash as string));
});

test("reset-password: unknown token is rejected", async () => {
  const res = await api("POST", "/api/auth/reset-password", {
    body: { token: "deadbeef", newPassword: NEW_PASSWORD },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /invalid or expired/i);
});

test("reset-password: password length is validated", async () => {
  const { user } = await seedUser({ email: `reset-length-${Date.now()}@example.com` });
  const rawToken = await setResetToken(user);

  const short = await api("POST", "/api/auth/reset-password", {
    body: { token: rawToken, newPassword: "short" },
  });
  assert.equal(short.status, 400);
  assert.match(short.body.message, /between 8 and 128/i);

  const long = await api("POST", "/api/auth/reset-password", {
    body: { token: rawToken, newPassword: "x".repeat(129) },
  });
  assert.equal(long.status, 400);
  assert.match(long.body.message, /between 8 and 128/i);
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
