import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getEnv, assertBootEnv } from "../config/env";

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

test("blank string is treated as unset", () => {
  process.env.MONGODB_URI = "";
  const env = getEnv();
  assert.equal(env.MONGODB_URI, undefined);
});

test("PORT defaults to 5000", () => {
  delete process.env.PORT;
  assert.equal(getEnv().PORT, 5000);
  process.env.PORT = "";
  assert.equal(getEnv().PORT, 5000);
});

test("PORT 'abc' throws and message contains PORT but not abc", () => {
  process.env.PORT = "abc";
  assert.throws(
    () => getEnv(),
    (err) => {
      assert.match((err as Error).message, /PORT/);
      assert.doesNotMatch((err as Error).message, /abc/);
      return true;
    }
  );
});

test("assertBootEnv throws listing MONGODB_URI when missing", () => {
  delete process.env.MONGODB_URI;
  process.env.JWT_SECRET = "a".repeat(32);
  assert.throws(
    () => assertBootEnv(),
    (err) => {
      assert.match((err as Error).message, /MONGODB_URI/);
      return true;
    }
  );
});

test("JWT_SECRET shorter than 32 throws", () => {
  process.env.MONGODB_URI = "mongodb://example/test";
  process.env.JWT_SECRET = "short";
  assert.throws(
    () => assertBootEnv(),
    (err) => {
      assert.match((err as Error).message, /JWT_SECRET/);
      return true;
    }
  );
});

test("production without CORS_ORIGINS throws", () => {
  process.env.NODE_ENV = "production";
  process.env.MONGODB_URI = "mongodb://example/test";
  process.env.JWT_SECRET = "a".repeat(32);
  process.env.FRONTEND_URL = "http://localhost:3000";
  delete process.env.CORS_ORIGINS;
  assert.throws(
    () => assertBootEnv(),
    (err) => {
      assert.match((err as Error).message, /CORS_ORIGINS/);
      return true;
    }
  );
});
