import assert from "node:assert/strict";
import { test } from "node:test";
import { NOTIFICATIONS, isEnabled } from "../config/notifications";

test("every notification key matches (auth|order). prefix", () => {
  for (const key of Object.keys(NOTIFICATIONS)) {
    assert.match(key, /^(auth|order|contact)\./);
  }
});

test("required events are always enabled", () => {
  assert.equal(isEnabled("auth.signupVerify", "customerEmail"), true);
});

test("unknown event is disabled", () => {
  assert.equal(isEnabled("does.not.exist", "customerEmail"), false);
});

test("order.status.placed is disabled", () => {
  assert.equal(isEnabled("order.status.placed", "customerEmail"), false);
});

test("order.created defaults", () => {
  assert.equal(isEnabled("order.created", "customerEmail"), true);
  assert.equal(isEnabled("order.created", "adminEmail"), true);
  assert.equal(isEnabled("order.created", "customerWhatsApp"), false);
});