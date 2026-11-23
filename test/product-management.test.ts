import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, disconnect, api, seedUser } from "./helpers";
import Product = require("../models/Product");

let admin: any;

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
});

const IMAGE_A =
  "https://res.cloudinary.com/example/image/upload/v1/allpastels/products/a.jpg";
const IMAGE_B =
  "https://res.cloudinary.com/example/image/upload/v1/allpastels/products/b.jpg";
const IMAGE_C =
  "https://res.cloudinary.com/example/image/upload/v1/allpastels/products/c.jpg";

function baseCreateBody() {
  return {
    name: "Linen Wrap Dress",
    description: "A relaxed linen dress in soft ivory.",
    price: 2890,
    category: "Women",
    images: [IMAGE_A, IMAGE_B, IMAGE_C],
    stock: 12,
    sizes: ["S", "M", "L"],
    isActive: true,
  };
}

test("create product with multiple images and SEO fields", async () => {
  const res = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      ...baseCreateBody(),
      metaTitle: "Linen Wrap Dress in Ivory | AllPastels",
      metaDescription: "A relaxed linen dress in soft ivory with a tie waist.",
      metaKeywords: "linen dress, ivory dress, wrap dress",
      imageAlt: "Ivory linen wrap dress on a model, front view",
    },
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  const product = res.body.data;
  assert.equal(product.name, "Linen Wrap Dress");
  assert.deepEqual(product.images, [IMAGE_A, IMAGE_B, IMAGE_C]);
  assert.equal(product.metaTitle, "Linen Wrap Dress in Ivory | AllPastels");
  assert.equal(
    product.metaDescription,
    "A relaxed linen dress in soft ivory with a tie waist."
  );
  assert.equal(product.metaKeywords, "linen dress, ivory dress, wrap dress");
  assert.equal(
    product.imageAlt,
    "Ivory linen wrap dress on a model, front view"
  );

  // Database persistence: the document on disk matches the API response.
  const stored = (await Product.findById(product._id).lean())!;
  assert.equal(stored.images.length, 3);
  assert.equal(stored.images[0], IMAGE_A);
  assert.equal(stored.metaTitle, "Linen Wrap Dress in Ivory | AllPastels");
  assert.equal(stored.imageAlt, "Ivory linen wrap dress on a model, front view");
});

test("products created before the SEO fields exist read back as empty strings", async () => {
  // Simulates a legacy record: saved raw, bypassing the route defaults.
  const legacy = await Product.collection.insertOne({
    name: "Legacy Scarf",
    price: 990,
    category: "Accessories",
    images: [IMAGE_A],
    stock: 5,
    sizes: [],
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const res = await api("GET", `/api/products/${legacy.insertedId.toString()}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.data.images, [IMAGE_A]);
  assert.equal(res.body.data.metaTitle, "");
  assert.equal(res.body.data.metaDescription, "");
  assert.equal(res.body.data.metaKeywords, "");
  assert.equal(res.body.data.imageAlt, "");
});

test("get and list include images and SEO fields", async () => {
  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: baseCreateBody(),
  });
  const id = created.body.data._id;

  const single = await api("GET", `/api/products/${id}`);
  assert.equal(single.status, 200);
  assert.equal(single.body.data.images.length, 3);
  assert.equal(single.body.data.metaTitle, "");

  const list = await api("GET", "/api/products");
  assert.equal(list.status, 200);
  const found = list.body.data.find((item: any) => item._id === id);
  assert.ok(found, "created product appears in the listing");
  assert.deepEqual(found.images, [IMAGE_A, IMAGE_B, IMAGE_C]);
  assert.equal(found.metaDescription, "");
});

test("update reorders, removes and adds images; untouched images are preserved", async () => {
  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      ...baseCreateBody(),
      images: [IMAGE_A, IMAGE_B, IMAGE_C],
      metaTitle: "Original title",
    },
  });
  const id = created.body.data._id;

  // Reorder: C becomes the cover, A drops, B stays.
  const updated = await api("PUT", `/api/products/${id}`, {
    token: admin.token,
    body: { images: [IMAGE_C, IMAGE_B] },
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.data.images, [IMAGE_C, IMAGE_B]);

  // Partial update without an images key must leave images untouched.
  const seoOnly = await api("PUT", `/api/products/${id}`, {
    token: admin.token,
    body: { metaTitle: "New SEO title", metaKeywords: "dress, linen" },
  });
  assert.equal(seoOnly.status, 200);
  assert.deepEqual(seoOnly.body.data.images, [IMAGE_C, IMAGE_B]);
  assert.equal(seoOnly.body.data.metaTitle, "New SEO title");
  assert.equal(seoOnly.body.data.metaKeywords, "dress, linen");

  // Persisted exactly as the API reported.
  const stored = (await Product.findById(id).lean())!;
  assert.deepEqual(stored.images, [IMAGE_C, IMAGE_B]);
  assert.equal(stored.metaTitle, "New SEO title");
});

test("clearing SEO fields falls back to empty strings", async () => {
  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), metaTitle: "Keep me", imageAlt: "Alt" },
  });
  const id = created.body.data._id;

  const updated = await api("PUT", `/api/products/${id}`, {
    token: admin.token,
    body: { metaTitle: "", imageAlt: "" },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.metaTitle, "");
  assert.equal(updated.body.data.imageAlt, "");
});

test("image URL and SEO validation", async () => {
  const badUrl = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), images: [IMAGE_A, "not-a-url"] },
  });
  assert.equal(badUrl.status, 400);
  assert.match(badUrl.body.message, /Invalid images/i);

  const javascriptUrl = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      ...baseCreateBody(),
      images: ["javascript:alert(1)"],
    },
  });
  assert.equal(javascriptUrl.status, 400);
  assert.match(javascriptUrl.body.message, /Invalid images/i);

  const tooMany = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      ...baseCreateBody(),
      images: Array.from({ length: 11 }, (_, i) => `${IMAGE_A}?v=${i}`),
    },
  });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.message, /Invalid images/i);

  const longMetaTitle = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), metaTitle: "x".repeat(201) },
  });
  assert.equal(longMetaTitle.status, 400);
  assert.match(longMetaTitle.body.message, /Invalid metaTitle/i);

  const longMetaDescription = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), metaDescription: "x".repeat(501) },
  });
  assert.equal(longMetaDescription.status, 400);
  assert.match(longMetaDescription.body.message, /Invalid metaDescription/i);

  const longKeywords = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), metaKeywords: "x".repeat(501) },
  });
  assert.equal(longKeywords.status, 400);
  assert.match(longKeywords.body.message, /Invalid metaKeywords/i);

  const longAlt = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), imageAlt: "x".repeat(201) },
  });
  assert.equal(longAlt.status, 400);
  assert.match(longAlt.body.message, /Invalid imageAlt/i);

  const nonStringMeta = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), metaTitle: 12345 },
  });
  assert.equal(nonStringMeta.status, 400);
  assert.match(nonStringMeta.body.message, /Invalid metaTitle/i);
});

test("image URL host allowlist (L9)", async () => {
  const httpUrl = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), images: ["http://res.cloudinary.com/example/image/upload/v1/allpastels/products/a.jpg"] },
  });
  assert.equal(httpUrl.status, 400);
  assert.match(httpUrl.body.message, /Invalid images/i);

  const otherHost = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), images: ["https://example.com/foo.jpg"] },
  });
  assert.equal(otherHost.status, 400);
  assert.match(otherHost.body.message, /Invalid images/i);
});

test("unknown fields are still rejected (no injection through SEO keys)", async () => {
  const res = await api("POST", "/api/products", {
    token: admin.token,
    body: { ...baseCreateBody(), metaKeywords: "fine", rogueField: "nope" },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /Unknown field: rogueField/);
});

test("non-admins cannot write products", async () => {
  const shopper = await seedUser();
  const res = await api("POST", "/api/products", {
    token: shopper.token,
    body: baseCreateBody(),
  });
  assert.equal(res.status, 403);
});

test("soft delete removes the product from public listings", async () => {
  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: baseCreateBody(),
  });
  const id = created.body.data._id;

  const removed = await api("DELETE", `/api/products/${id}`, {
    token: admin.token,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.isActive, false);

  const single = await api("GET", `/api/products/${id}`);
  assert.equal(single.status, 404);

  const list = await api("GET", "/api/products");
  assert.ok(!list.body.data.some((item: any) => item._id === id));
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
