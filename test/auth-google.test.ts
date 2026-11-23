process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";

import assert from "node:assert/strict";
import { test } from "node:test";

import helpers = require("./helpers");
import User = require("../models/User");
import { verifyAccessToken } from "../services/auth/tokens";
import { setGoogleVerifierForTests } from "../services/auth/google";
import type { GoogleProfile } from "../services/auth/google";

const { connect, disconnect, api, seedUser } = helpers;

const TOKEN_NEW = "google-new-user-token-abcdefghijklmnopqrstuvwxyz";
const TOKEN_REPEAT = "google-repeat-user-token-abcdefghijklmnopqrstuvwxyz";
const TOKEN_LINK = "google-link-user-token-abcdefghijklmnopqrstuvwxyz";
const TOKEN_UNVERIFIED = "google-unverified-email-token-abcdefghijklmnopqrstuvwxyz";
const TOKEN_INVALID = "google-invalid-token-abcdefghijklmnopqrstuvwxyz";
const TOKEN_NOTCONFIG = "google-not-configured-token-abcdefghijklmnopqrstuvwxyz";

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("a) new Google user -> 200, token aud app, authProviders [google], no passwordHash", { concurrency: false }, async () => {
  setGoogleVerifierForTests(async (t: string) => {
    if (t === TOKEN_NEW) {
      return { sub: "sub-new-1", email: "newgoogle@example.com", emailVerified: true, name: "New Google" } as GoogleProfile;
    }
    throw new Error("GOOGLE_TOKEN_INVALID");
  });
  const res = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_NEW } });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const claims = verifyAccessToken(res.body.token);
  assert.equal(claims.aud, "app");
  const user = await User.findById(res.body.data.id).select("+passwordHash +authProviders +googleId");
  const u = user as { authProviders?: string[]; passwordHash?: string; googleId?: string };
  assert.deepEqual(u.authProviders, ["google"]);
  assert.equal(u.passwordHash, undefined);
  assert.equal(u.googleId, "sub-new-1");
  setGoogleVerifierForTests(null);
});

test("b) same sub again -> same user id", { concurrency: false }, async () => {
  setGoogleVerifierForTests(async (t: string) => {
    if (t === TOKEN_REPEAT) {
      return { sub: "sub-repeat-1", email: "repeat@example.com", emailVerified: true, name: "Repeat User" } as GoogleProfile;
    }
    throw new Error("GOOGLE_TOKEN_INVALID");
  });
  const first = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_REPEAT } });
  assert.equal(first.status, 200);
  const second = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_REPEAT } });
  assert.equal(second.status, 200);
  assert.equal(second.body.data.id, first.body.data.id);
  setGoogleVerifierForTests(null);
});

test("c) verified email matching existing password user -> links", { concurrency: false }, async () => {
  const email = `link-${Date.now()}@example.com`;
  const { user } = await seedUser({ email });
  setGoogleVerifierForTests(async (t: string) => {
    if (t === TOKEN_LINK) {
      return { sub: "sub-link-1", email, emailVerified: true, name: "Link User" } as GoogleProfile;
    }
    throw new Error("GOOGLE_TOKEN_INVALID");
  });
  const res = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_LINK } });
  assert.equal(res.status, 200);
  const updated = await User.findById(user._id).select("+googleId +authProviders");
  const ul = updated as { googleId?: string; authProviders?: string[] };
  assert.equal(ul.googleId, "sub-link-1");
  assert.ok(ul.authProviders?.includes("password"));
  assert.ok(ul.authProviders?.includes("google"));
  setGoogleVerifierForTests(null);
});

test("d) unverified email matching existing user -> 409, user unchanged", { concurrency: false }, async () => {
  const email = `unverified-${Date.now()}@example.com`;
  const { user } = await seedUser({ email });
  setGoogleVerifierForTests(async (t: string) => {
    if (t === TOKEN_UNVERIFIED) {
      return { sub: "sub-unver-1", email, emailVerified: false, name: "Unver User" } as GoogleProfile;
    }
    throw new Error("GOOGLE_TOKEN_INVALID");
  });
  const res = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_UNVERIFIED } });
  assert.equal(res.status, 409);
  assert.equal(res.body.message, "Please sign in with your password, then link Google from your account.");
  const updated2 = await User.findById(user._id).select("+googleId +authProviders");
  const uu = updated2 as { googleId?: string };
  assert.equal(uu.googleId, undefined);
  setGoogleVerifierForTests(null);
});

test("e) verifier errors and validation", { concurrency: false }, async () => {
  // invalid token
  setGoogleVerifierForTests(async () => {
    throw new Error("GOOGLE_TOKEN_INVALID");
  });
  let res = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_INVALID } });
  assert.equal(res.status, 401);
  assert.equal(res.body.message, "Google sign-in failed");

  // not configured (default verifier, no client id)
  setGoogleVerifierForTests(null);
  res = await api("POST", "/api/auth/google", { body: { idToken: TOKEN_NOTCONFIG } });
  assert.equal(res.status, 503);
  assert.equal(res.body.message, "Google sign-in is not configured");

  // missing / short idToken
  setGoogleVerifierForTests(async () => ({ sub: "x", email: null, emailVerified: false, name: null }));
  res = await api("POST", "/api/auth/google", { body: {} });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Google sign-in failed");
  res = await api("POST", "/api/auth/google", { body: { idToken: "short" } });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Google sign-in failed");
  setGoogleVerifierForTests(null);
});

test("f) Google-only user login with password -> 401 Invalid credentials", { concurrency: false }, async () => {
  const email = `googleonly-${Date.now()}@example.com`;
  setGoogleVerifierForTests(async (t: string) => {
    if (t === "google-only-token-abcdefghijklmnopqrstuvwxyz") {
      return { sub: `sub-googleonly-${Date.now()}`, email, emailVerified: true, name: "Google Only" } as GoogleProfile;
    }
    throw new Error("GOOGLE_TOKEN_INVALID");
  });
  const created = await api("POST", "/api/auth/google", { body: { idToken: "google-only-token-abcdefghijklmnopqrstuvwxyz" } });
  assert.equal(created.status, 200);
  // login with any password
  const login = await api("POST", "/api/auth/login", { body: { email, password: "AnyPassword123!" } });
  assert.equal(login.status, 401);
  assert.equal(login.body.message, "Invalid credentials");
  setGoogleVerifierForTests(null);
});

test("g) brand-new Google user with UNverified email -> 401, nothing created", { concurrency: false }, async () => {
  setGoogleVerifierForTests(async () => ({ sub: "sub-unverified-new", email: "fresh-unverified@example.com", emailVerified: false, name: "X" } as GoogleProfile));
  const res = await api("POST", "/api/auth/google", { body: { idToken: "unverified-new-token-0123456789" } });
  assert.equal(res.status, 401);
  assert.equal(await User.countDocuments({ email: "fresh-unverified@example.com" }), 0);
  setGoogleVerifierForTests(null);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
