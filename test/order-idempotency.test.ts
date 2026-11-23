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
test("setup: connect", { concurrency: false }, async () => {
  await connect();
});

test("guest A creates with key K; guest B same K different email -> 409, no order data", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  const K = "idem-guest-cross-0001";
  const bodyA = {
    items: [{ productId: product._id, qty: 1 }],
    customerEmail: "a@x.com",
    shippingAddress: validAddress(),
    idempotencyKey: K,
  };
  const first = await api("POST", "/api/orders", { body: bodyA });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.ok(!JSON.stringify(first.body).includes("idempotencyOwner"));

  const bodyB = {
    items: [{ productId: product._id, qty: 1 }],
    customerEmail: "b@x.com",
    shippingAddress: validAddress(),
    idempotencyKey: K,
  };
  const second = await api("POST", "/api/orders", { body: bodyB });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.success, false);
  assert.equal(second.body.message, "Idempotency key already used");
  assert.equal(second.body.data, undefined);
  assert.ok(!JSON.stringify(second.body).includes("idempotencyOwner"));

  // guest A replays K with same email -> 200 replayed
  const replay = await api("POST", "/api/orders", { body: bodyA });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.data.orderNumber, first.body.data.orderNumber);
  assert.ok(!JSON.stringify(replay.body).includes("idempotencyOwner"));
});

test("user U creates with key K2 via /checkout; user V posts K2 to POST / -> 409", async () => {
  const userU = await seedUser();
  const userV = await seedUser();
  const product = await seedProduct({ price: 100, stock: 10 });
  await seedCart(userU.user._id, [{ productId: product._id, qty: 1 }]);
  const K2 = "idem-user-cross-0002";
  const first = await api("POST", "/api/orders/checkout", {
    token: userU.token,
    body: { shippingAddress: validAddress(), idempotencyKey: K2 },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const second = await api("POST", "/api/orders", {
    token: userV.token,
    body: {
      items: [{ productId: product._id, qty: 1 }],
      idempotencyKey: K2,
      shippingAddress: validAddress(),
    },
  });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.success, false);
  assert.equal(second.body.message, "Idempotency key already used");
  assert.ok(!JSON.stringify(second.body).includes("idempotencyOwner"));
});

test("guest without email using key K3 then same request again -> second 409", async () => {
  const product = await seedProduct({ price: 100, stock: 10 });
  const K3 = "idem-guest-noemail-0003";
  const body = {
    items: [{ productId: product._id, qty: 1 }],
    idempotencyKey: K3,
    shippingAddress: validAddress(),
  };
  const first = await api("POST", "/api/orders", { body });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await api("POST", "/api/orders", { body });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.success, false);
  assert.equal(second.body.message, "Idempotency key already used");
  assert.ok(!JSON.stringify(second.body).includes("idempotencyOwner"));
});

test("response bodies (mine/list) never contain idempotencyOwner", async () => {
  const res = await api("GET", "/api/orders/mine", { token: (await seedUser()).token });
  // may be 401? actually token valid; just ensure no leak if data
  assert.ok(!JSON.stringify(res.body).includes("idempotencyOwner"));
});

test("teardown", { concurrency: false }, async () => {
  await disconnect();
});
