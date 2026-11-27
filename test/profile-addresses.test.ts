import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connect,
  disconnect,
  api,
  seedUser,
  seedProduct,
  seedCart,
  validAddress,
} from "./helpers";
import User = require("../models/User");
import Address = require("../models/Address");

let userA: any;
let userB: any;

test("setup: connect and seed principals", { concurrency: false }, async () => {
  await connect();
  userA = await seedUser();
  userB = await seedUser();
});

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------
test("profile endpoints require authentication", async () => {
  const me = await api("GET", "/api/auth/me");
  assert.equal(me.status, 401);

  const update = await api("PUT", "/api/auth/profile", {
    body: { name: "Nope", email: "nope@example.com", phone: "" },
  });
  assert.equal(update.status, 401);
});

test("profile update persists name and phone for the signed-in user only", async () => {
  const update = await api("PUT", "/api/auth/profile", {
    token: userA.token,
    body: {
      name: "Aarav Patel",
      email: userA.user.email,
      phone: "+91 98450 12345",
    },
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(update.body.data.name, "Aarav Patel");
  assert.equal(update.body.data.phone, "+91 98450 12345");
  assert.equal(update.body.emailVerificationRequired, false);

  const me = await api("GET", "/api/auth/me", { token: userA.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.data.name, "Aarav Patel");
  assert.equal(me.body.data.phone, "+91 98450 12345");

  const other = await api("GET", "/api/auth/me", { token: userB.token });
  assert.notEqual(other.body.data.name, "Aarav Patel");

  const stored = await User.findById(userA.user._id);
  assert.ok(stored);
  assert.equal(stored!.name, "Aarav Patel");
  assert.equal(stored!.phone, "+91 98450 12345");
});

test("profile validation rejects bad names, emails and phone numbers", async () => {
  const base = {
    name: "Valid Name",
    email: userA.user.email,
    phone: "+91 98450 12345",
  };

  const shortName = await api("PUT", "/api/auth/profile", {
    token: userA.token,
    body: { ...base, name: "A" },
  });
  assert.equal(shortName.status, 400);

  const badEmail = await api("PUT", "/api/auth/profile", {
    token: userA.token,
    body: { ...base, email: "not-an-email" },
  });
  assert.equal(badEmail.status, 400);

  const badPhone = await api("PUT", "/api/auth/profile", {
    token: userA.token,
    body: { ...base, phone: "call-me" },
  });
  assert.equal(badPhone.status, 400);
});

test("changing email requires re-verification and enforces uniqueness", async () => {
  const newEmail = `changed-${Date.now()}@example.com`;
  const update = await api("PUT", "/api/auth/profile", {
    token: userA.token,
    body: { name: "Aarav Patel", email: newEmail, phone: "" },
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(update.body.emailVerificationRequired, true);
  assert.equal(update.body.data.email, newEmail);
  assert.equal(update.body.data.isEmailVerified, false);

  const stored = await User.findById(userA.user._id).select(
    "+emailVerificationHash +emailVerificationExpires"
  );
  assert.ok(stored);
  assert.equal(stored!.email, newEmail);
  assert.equal(stored!.isEmailVerified, false);
  assert.ok(stored!.emailVerificationHash);
  assert.ok(stored!.emailVerificationExpires);

  const duplicate = await api("PUT", "/api/auth/profile", {
    token: userA.token,
    body: { name: "Aarav Patel", email: userB.user.email, phone: "" },
  });
  assert.equal(duplicate.status, 409);

  userA.user = stored;
});

// ---------------------------------------------------------------------------
// Address book
// ---------------------------------------------------------------------------
const addressPayload = (overrides: Record<string, unknown> = {}) => ({
  label: "Home",
  ...validAddress(),
  ...overrides,
});

test("address book requires authentication", async () => {
  const res = await api("GET", "/api/addresses");
  assert.equal(res.status, 401);
});

test("first address is default; only one default can exist", async () => {
  const empty = await api("GET", "/api/addresses", { token: userA.token });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.data, []);

  const first = await api("POST", "/api/addresses", {
    token: userA.token,
    body: addressPayload({ label: "Home", line1: "12 Pastel Lane" }),
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.data.isDefault, true);

  const second = await api("POST", "/api/addresses", {
    token: userA.token,
    body: addressPayload({
      label: "Studio",
      line1: "88 Church Street",
      isDefault: true,
    }),
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.data.isDefault, true);

  const list = await api("GET", "/api/addresses", { token: userA.token });
  assert.equal(list.body.count, 2);
  const defaults = list.body.data.filter((a: any) => a.isDefault);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].id, second.body.data.id);

  const stored = await Address.find({ user: userA.user._id });
  assert.equal(stored.filter((a: any) => a.isDefault).length, 1);
});

test("address payload validation rejects missing and unknown fields", async () => {
  const missing = await api("POST", "/api/addresses", {
    token: userA.token,
    body: { ...addressPayload(), city: "" },
  });
  assert.equal(missing.status, 400);

  const badPhone = await api("POST", "/api/addresses", {
    token: userA.token,
    body: addressPayload({ phone: "abc" }),
  });
  assert.equal(badPhone.status, 400);

  const unknown = await api("POST", "/api/addresses", {
    token: userA.token,
    body: { ...addressPayload(), admin: true },
  });
  assert.equal(unknown.status, 400);
});

test("addresses can be edited and made default", async () => {
  const list = await api("GET", "/api/addresses", { token: userA.token });
  const home = list.body.data.find((a: any) => a.label === "Home");
  const studio = list.body.data.find((a: any) => a.label === "Studio");
  assert.ok(home && studio);

  const edited = await api("PUT", `/api/addresses/${home.id}`, {
    token: userA.token,
    body: addressPayload({
      label: "Home edited",
      line1: "14 Banyan Residency",
      isDefault: true,
    }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.data.line1, "14 Banyan Residency");
  assert.equal(edited.body.data.label, "Home edited");
  assert.equal(edited.body.data.isDefault, true);

  const afterEdit = await api("GET", "/api/addresses", { token: userA.token });
  assert.equal(afterEdit.body.data.filter((a: any) => a.isDefault).length, 1);

  const madeDefault = await api("POST", `/api/addresses/${studio.id}/default`, {
    token: userA.token,
  });
  assert.equal(madeDefault.status, 200);
  assert.equal(madeDefault.body.data.isDefault, true);

  const finalList = await api("GET", "/api/addresses", { token: userA.token });
  assert.equal(finalList.body.data.filter((a: any) => a.isDefault).length, 1);
  assert.equal(
    finalList.body.data.find((a: any) => a.isDefault).id,
    studio.id
  );
});

test("deleting the default promotes another address", async () => {
  const before = await api("GET", "/api/addresses", { token: userA.token });
  const currentDefault = before.body.data.find((a: any) => a.isDefault);
  assert.ok(currentDefault);

  const removed = await api("DELETE", `/api/addresses/${currentDefault.id}`, {
    token: userA.token,
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  const after = await api("GET", "/api/addresses", { token: userA.token });
  assert.ok(after.body.data.length >= 1);
  assert.equal(after.body.data.filter((a: any) => a.isDefault).length, 1);
});

test("customers cannot read or modify another customer's addresses", async () => {
  const otherList = await api("GET", "/api/addresses", { token: userB.token });
  assert.equal(otherList.status, 200);
  assert.deepEqual(otherList.body.data, []);

  const mine = await api("GET", "/api/addresses", { token: userA.token });
  const target = mine.body.data[0];
  assert.ok(target);

  const update = await api("PUT", `/api/addresses/${target.id}`, {
    token: userB.token,
    body: addressPayload({ line1: "Hijacked" }),
  });
  assert.equal(update.status, 404);

  const makeDefault = await api("POST", `/api/addresses/${target.id}/default`, {
    token: userB.token,
  });
  assert.equal(makeDefault.status, 404);

  const remove = await api("DELETE", `/api/addresses/${target.id}`, {
    token: userB.token,
  });
  assert.equal(remove.status, 404);

  const stillThere = await Address.findById(target.id);
  assert.ok(stillThere);
  assert.notEqual(stillThere!.line1, "Hijacked");
});

// ---------------------------------------------------------------------------
// Checkout integration
// ---------------------------------------------------------------------------
test("checkout uses a saved address snapshot and blocks deleting it while active", async () => {
  const product = await seedProduct({ price: 200, stock: 10 });
  await seedCart(userA.user._id, [{ productId: product._id, qty: 1 }]);

  const created = await api("POST", "/api/addresses", {
    token: userA.token,
    body: addressPayload({
      label: "Checkout",
      fullName: "Snapshot Name",
      line1: "1 Original Street",
      isDefault: false,
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const saved = created.body.data;

  const checkout = await api("POST", "/api/orders/checkout", {
    token: userA.token,
    body: {
      shippingAddressId: saved.id,
      // Deliberately conflicting client address: the saved snapshot wins.
      shippingAddress: validAddress(),
    },
  });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  const order = checkout.body.data;
  assert.equal(order.shippingAddress.line1, "1 Original Street");
  assert.equal(order.shippingAddress.fullName, "Snapshot Name");
  assert.equal(String(order.shippingAddressId), saved.id);

  const edited = await api("PUT", `/api/addresses/${saved.id}`, {
    token: userA.token,
    body: addressPayload({
      label: "Checkout",
      fullName: "Snapshot Name",
      line1: "2 Changed Street",
      isDefault: false,
    }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  const orderAfterEdit = await api("GET", `/api/orders/${order.orderNumber}`, {
    token: userA.token,
  });
  assert.equal(orderAfterEdit.status, 200);
  assert.equal(orderAfterEdit.body.data.shippingAddress.line1, "1 Original Street");

  const blocked = await api("DELETE", `/api/addresses/${saved.id}`, {
    token: userA.token,
  });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /still being processed/i);

  const cancel = await api("POST", `/api/orders/${order.orderNumber}/cancel`, {
    token: userA.token,
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));

  const removed = await api("DELETE", `/api/addresses/${saved.id}`, {
    token: userA.token,
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
});

test("guest checkout with a typed address still works", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  const res = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      shippingAddress: validAddress(),
      customerEmail: "guest@example.com",
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.user, null);
  assert.equal(res.body.data.shippingAddress.city, "Pune");
});

test("guests cannot use a saved shippingAddressId", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  const res = await api("POST", "/api/orders", {
    body: {
      items: [{ productId: product._id, qty: 1 }],
      shippingAddressId: "64b000000000000000000000",
    },
  });
  assert.equal(res.status, 401);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
