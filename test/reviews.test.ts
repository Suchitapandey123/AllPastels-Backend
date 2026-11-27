import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, disconnect, api, seedUser, seedProduct } from "./helpers";
import Product = require("../models/Product");
import Review = require("../models/Review");

function reviewBody(overrides: Record<string, unknown> = {}) {
  return {
    rating: 5,
    title: "Lovely fabric and fit",
    body: "The linen is substantial and it washed beautifully on the first try.",
    sizePurchased: "M",
    ...overrides,
  };
}

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
});

test("reviews listing is public and starts empty", async () => {
  const product = await seedProduct({ price: 2400 });

  const res = await api("GET", `/api/products/${product._id}/reviews`);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.total, 0);
  assert.equal(res.body.data.average, 0);
  assert.equal(res.body.data.reviews.length, 0);
  assert.equal(res.body.data.breakdown.length, 5);
  assert.equal(res.body.data.pageCount, 1);
});

test("review submission requires authentication", async () => {
  const product = await seedProduct({ price: 2500 });

  const res = await api("POST", `/api/products/${product._id}/reviews`, {
    body: reviewBody(),
  });
  assert.equal(res.status, 401);
  assert.equal(res.body.success, false);
});

test("review submission validates rating and copy", async () => {
  const { token } = await seedUser();
  const product = await seedProduct({ price: 2600 });
  const path = `/api/products/${product._id}/reviews`;

  const missing = await api("POST", path, { token, body: { rating: 5 } });
  assert.equal(missing.status, 400);

  const badRating = await api("POST", path, {
    token,
    body: reviewBody({ rating: 6 }),
  });
  assert.equal(badRating.status, 400);

  const floatRating = await api("POST", path, {
    token,
    body: reviewBody({ rating: 4.5 }),
  });
  assert.equal(floatRating.status, 400);

  const shortBody = await api("POST", path, {
    token,
    body: reviewBody({ body: "Short" }),
  });
  assert.equal(shortBody.status, 400);

  const unknownField = await api("POST", path, {
    token,
    body: reviewBody({ author: "Impostor" }),
  });
  assert.equal(unknownField.status, 400);
});

test("a customer can submit one review and the product rating updates", async () => {
  const { token } = await seedUser();
  const product = await seedProduct({ price: 2700 });
  const path = `/api/products/${product._id}/reviews`;

  const created = await api("POST", path, { token, body: reviewBody() });
  assert.equal(created.status, 201);
  assert.equal(created.body.success, true);
  assert.equal(created.body.data.review.rating, 5);
  assert.equal(created.body.data.review.mine, true);
  assert.equal(created.body.data.review.verifiedPurchase, false);
  assert.equal(created.body.data.total, 1);
  assert.equal(created.body.data.average, 5);
  assert.equal(created.body.data.recommended, 100);

  const stored = await Review.findOne({ product: product._id });
  assert.ok(stored);
  assert.equal(stored!.rating, 5);
  assert.equal(stored!.authorName.length > 0, true);

  const productDoc = await Product.findById(product._id);
  assert.ok(productDoc);
  assert.equal(productDoc!.rating, 5);
  assert.equal(productDoc!.reviewCount, 1);

  const detail = await api("GET", `/api/products/${product._id}`);
  assert.equal(detail.body.data.rating, 5);
  assert.equal(detail.body.data.reviewCount, 1);

  const duplicate = await api("POST", path, { token, body: reviewBody() });
  assert.equal(duplicate.status, 409);
});

test("listing aggregates multiple reviews into an average and breakdown", async () => {
  const first = await seedUser();
  const second = await seedUser();
  const product = await seedProduct({ price: 2800 });
  const path = `/api/products/${product._id}/reviews`;

  await api("POST", path, { token: first.token, body: reviewBody({ rating: 5 }) });
  await api("POST", path, {
    token: second.token,
    body: reviewBody({ rating: 3, title: "Nice but sizes run large" }),
  });

  const listed = await api("GET", path);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.data.total, 2);
  assert.equal(listed.body.data.average, 4);
  assert.equal(listed.body.data.recommended, 50);

  const fiveStar = listed.body.data.breakdown.find((row: any) => row.stars === 5);
  const threeStar = listed.body.data.breakdown.find((row: any) => row.stars === 3);
  assert.equal(fiveStar.count, 1);
  assert.equal(fiveStar.percent, 50);
  assert.equal(threeStar.count, 1);
  assert.equal(threeStar.percent, 50);
  assert.equal(listed.body.data.reviews.length, 2);

  const mine = await api("GET", `${path}/mine`, { token: first.token });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.data.review.rating, 5);
  assert.equal(mine.body.data.review.mine, true);

  const noMine = await api("GET", `${path}/mine`, { token: second.token });
  assert.equal(noMine.body.data.review.rating, 3);
});

test("owners can edit and delete their review; other users cannot", async () => {
  const owner = await seedUser();
  const other = await seedUser();
  const product = await seedProduct({ price: 2900 });
  const base = `/api/products/${product._id}/reviews`;

  const created = await api("POST", base, {
    token: owner.token,
    body: reviewBody({ rating: 4 }),
  });
  const reviewId = created.body.data.review.id;

  const updated = await api("PUT", `${base}/${reviewId}`, {
    token: owner.token,
    body: reviewBody({ rating: 2, title: "Changed my mind", body: "The colour faded after a wash." }),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.review.rating, 2);
  assert.equal(updated.body.data.review.edited, true);
  assert.equal(updated.body.data.average, 2);

  const forbidden = await api("PUT", `${base}/${reviewId}`, {
    token: other.token,
    body: reviewBody({ rating: 5 }),
  });
  assert.equal(forbidden.status, 403);

  const forbiddenDelete = await api("DELETE", `${base}/${reviewId}`, {
    token: other.token,
  });
  assert.equal(forbiddenDelete.status, 403);

  const deleted = await api("DELETE", `${base}/${reviewId}`, {
    token: owner.token,
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.data.total, 0);
  assert.equal(deleted.body.data.reviewId, reviewId);

  const productDoc = await Product.findById(product._id);
  assert.ok(productDoc);
  assert.equal(productDoc!.rating, 0);
  assert.equal(productDoc!.reviewCount, 0);

  const again = await api("DELETE", `${base}/${reviewId}`, {
    token: owner.token,
  });
  assert.equal(again.status, 404);
});

test("reviews are rejected for unknown or inactive products", async () => {
  const { token } = await seedUser();
  const missingId = "64b000000000000000000000";

  const missing = await api("GET", `/api/products/${missingId}/reviews`);
  assert.equal(missing.status, 404);

  const inactive = await seedProduct({ price: 3000 });
  await Product.findByIdAndUpdate(inactive._id, { isActive: false });

  const res = await api("POST", `/api/products/${inactive._id}/reviews`, {
    token,
    body: reviewBody(),
  });
  assert.equal(res.status, 404);
});

test("admin can list and delete any review", async () => {
  const customer = await seedUser();
  const admin = await seedUser({ admin: true });
  const nonAdmin = await seedUser();
  const product = await seedProduct({ price: 3100 });
  const base = `/api/products/${product._id}/reviews`;

  const created = await api("POST", base, {
    token: customer.token,
    body: reviewBody(),
  });
  const reviewId = created.body.data.review.id;

  const denied = await api("GET", "/api/reviews", { token: nonAdmin.token });
  assert.equal(denied.status, 403);

  const listed = await api("GET", "/api/reviews", { token: admin.token });
  assert.equal(listed.status, 200);
  assert.equal(Array.isArray(listed.body.data), true);
  const row = listed.body.data.find((entry: any) => entry.id === reviewId);
  assert.ok(row);
  assert.equal(row.product.id, String(product._id));
  assert.equal(row.product.name, product.name);

  const deleted = await api("DELETE", `/api/reviews/${reviewId}`, {
    token: admin.token,
  });
  assert.equal(deleted.status, 200);

  const productDoc = await Product.findById(product._id);
  assert.ok(productDoc);
  assert.equal(productDoc!.reviewCount, 0);

  const missing = await api("DELETE", `/api/reviews/${reviewId}`, {
    token: admin.token,
  });
  assert.equal(missing.status, 404);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
