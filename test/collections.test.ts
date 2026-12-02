import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, disconnect, api, seedUser } from "./helpers";
import Product = require("../models/Product");

let admin: any;

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
});

function productBody(overrides: Record<string, unknown> = {}) {
  return {
    name: "Test Product",
    description: "",
    price: 1000,
    category: "Women",
    images: [],
    stock: 5,
    sizes: [],
    isActive: true,
    ...overrides,
  };
}

test("admin can create collections; slugs are normalised and unique", async () => {
  const created = await api("POST", "/api/collections", {
    token: admin.token,
    body: {
      slug: "The-New-Edit",
      title: "The New Edit",
      tagline: "Soft silhouettes.",
      order: 1,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.success, true);
  assert.equal(created.body.data.slug, "the-new-edit");
  assert.equal(created.body.data.title, "The New Edit");

  await api("POST", "/api/collections", {
    token: admin.token,
    body: { slug: "warm-weather", title: "Warm Weather", order: 2 },
  });

  const duplicate = await api("POST", "/api/collections", {
    token: admin.token,
    body: { slug: "the-new-edit", title: "Duplicate" },
  });
  assert.equal(duplicate.status, 409);

  const invalid = await api("POST", "/api/collections", {
    token: admin.token,
    body: { slug: "Not A Slug", title: "Invalid" },
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.message, /Invalid slug/i);
});

test("products can belong to multiple collections and are de-duplicated", async () => {
  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({
      name: "Two Collections",
      collections: ["the-new-edit", " warm-weather ", "the-new-edit"],
    }),
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.data.collections, ["the-new-edit", "warm-weather"]);

  const single = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({ name: "One Collection", collections: ["the-new-edit"] }),
  });
  assert.equal(single.status, 201);

  const inactive = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({
      name: "Hidden Collection Product",
      collections: ["the-new-edit"],
      isActive: false,
    }),
  });
  assert.equal(inactive.status, 201);
});

test("collection list returns active collections with active product counts", async () => {
  const res = await api("GET", "/api/collections");
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);

  const newEdit = res.body.data.find((c: any) => c.slug === "the-new-edit");
  const warm = res.body.data.find((c: any) => c.slug === "warm-weather");
  assert.ok(newEdit, "the-new-edit is listed");
  assert.ok(warm, "warm-weather is listed");
  // The inactive product is not counted.
  assert.equal(newEdit.productCount, 2);
  assert.equal(warm.productCount, 1);
});

test("collection detail returns exactly the products tagged with its slug", async () => {
  const newEdit = await api("GET", "/api/collections/the-new-edit");
  assert.equal(newEdit.status, 200);
  assert.equal(newEdit.body.data.slug, "the-new-edit");
  assert.equal(newEdit.body.data.productCount, 2);

  const names = newEdit.body.data.products.map((p: any) => p.name).sort();
  assert.deepEqual(names, ["One Collection", "Two Collections"]);
  // The inactive product is excluded from the detail response too.
  assert.ok(
    !newEdit.body.data.products.some((p: any) => p.name === "Hidden Collection Product")
  );

  const warm = await api("GET", "/api/collections/warm-weather");
  assert.equal(warm.status, 200);
  assert.deepEqual(
    warm.body.data.products.map((p: any) => p.name),
    ["Two Collections"]
  );
  // A product in two collections still reports both memberships.
  assert.deepEqual(
    [...warm.body.data.products[0].collections].sort(),
    ["the-new-edit", "warm-weather"]
  );
});

test("collection products endpoint returns the same membership", async () => {
  const res = await api("GET", "/api/collections/the-new-edit/products");
  assert.equal(res.status, 200);
  assert.equal(res.body.count, 2);
  assert.deepEqual(
    res.body.data.map((p: any) => p.name).sort(),
    ["One Collection", "Two Collections"]
  );
});

test("product listing can be filtered by collection slug", async () => {
  const res = await api("GET", "/api/products?collection=the-new-edit");
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.data.map((p: any) => p.name).sort(),
    ["One Collection", "Two Collections"]
  );

  const invalid = await api("GET", "/api/products?collection=Not_A_Slug");
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.message, /Invalid collection/i);
});

test("invalid collection assignments are rejected", async () => {
  const badSlug = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({ collections: ["the-new-edit", "Not Valid!"] }),
  });
  assert.equal(badSlug.status, 400);
  assert.match(badSlug.body.message, /Invalid collections/i);

  const notArray = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({ collections: "the-new-edit" }),
  });
  assert.equal(notArray.status, 400);
  assert.match(notArray.body.message, /Invalid collections/i);

  const nonString = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({ collections: ["the-new-edit", 7] }),
  });
  assert.equal(nonString.status, 400);
  assert.match(nonString.body.message, /Invalid collections/i);
});

test("products without collections keep an empty array (legacy-safe)", async () => {
  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: productBody({ name: "No Collection" }),
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.data.collections, []);

  // A legacy document written before the field existed also reads back as [].
  const legacy = await Product.collection.insertOne({
    name: "Legacy Product",
    price: 500,
    category: "Accessories",
    images: [],
    stock: 1,
    sizes: [],
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const fetched = await api("GET", `/api/products/${legacy.insertedId.toString()}`);
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.body.data.collections, []);
});

test("collection metadata can be updated but the slug cannot change", async () => {
  const updated = await api("PUT", "/api/collections/warm-weather", {
    token: admin.token,
    body: { title: "Warm Weather Edit", tagline: "Linen days." },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.title, "Warm Weather Edit");
  assert.equal(updated.body.data.slug, "warm-weather");

  const rename = await api("PUT", "/api/collections/warm-weather", {
    token: admin.token,
    body: { slug: "warm" },
  });
  assert.equal(rename.status, 400);
  assert.match(rename.body.message, /Slug cannot be changed/i);
});

test("unknown collection slugs return 404 and invalid slugs return 400", async () => {
  const missing = await api("GET", "/api/collections/does-not-exist");
  assert.equal(missing.status, 404);

  const invalid = await api("GET", "/api/collections/Not_A_Slug");
  assert.equal(invalid.status, 400);
});

test("only admins can write collections", async () => {
  const shopper = await seedUser();
  const res = await api("POST", "/api/collections", {
    token: shopper.token,
    body: { slug: "shopper-collection", title: "Nope" },
  });
  assert.equal(res.status, 403);
});

test("deleting a collection is a soft delete that keeps product memberships", async () => {
  const removed = await api("DELETE", "/api/collections/warm-weather", {
    token: admin.token,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.isActive, false);

  const list = await api("GET", "/api/collections");
  assert.ok(!list.body.data.some((c: any) => c.slug === "warm-weather"));

  const detail = await api("GET", "/api/collections/warm-weather");
  assert.equal(detail.status, 404);

  // The product still carries the membership, so restoring the collection
  // would surface it again.
  const products = await api("GET", "/api/products?collection=warm-weather");
  assert.equal(products.status, 200);
  assert.deepEqual(
    products.body.data.map((p: any) => p.name),
    ["Two Collections"]
  );
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
