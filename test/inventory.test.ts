import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, disconnect, api, seedUser } from "./helpers";
import Product = require("../models/Product");
import StockMovement = require("../models/StockMovement");

let admin: any;
let shopper: any;
let products: any = {};

async function createProduct({
  name,
  category,
  stock,
  isActive = true,
}: {
  name: string;
  category: string;
  stock: number;
  isActive?: boolean;
}) {
  return Product.create({
    name,
    description: "",
    price: 1000,
    category,
    images: [],
    stock,
    sizes: [],
    isActive,
  });
}

test("setup: connect to test database", { concurrency: false }, async () => {
  await connect();
  admin = await seedUser({ admin: true });
  shopper = await seedUser();
  products = {
    plenty: await createProduct({
      name: "Linen Dress",
      category: "Women",
      stock: 25,
    }),
    low: await createProduct({
      name: "Silk Blouse",
      category: "Women",
      stock: 4,
    }),
    out: await createProduct({
      name: "Cotton Shirt",
      category: "Men",
      stock: 0,
    }),
    inactive: await createProduct({
      name: "Archive Jacket",
      category: "Men",
      stock: 2,
      isActive: false,
    }),
  };
});

test("inventory endpoints require an authenticated admin", async () => {
  const anonymous = await api("GET", "/api/inventory");
  assert.equal(anonymous.status, 401);

  const anonymousSettings = await api("GET", "/api/inventory/settings");
  assert.equal(anonymousSettings.status, 401);

  const customer = await api("GET", "/api/inventory", {
    token: shopper.token,
  });
  assert.equal(customer.status, 403);

  const customerSettings = await api("PUT", "/api/inventory/settings", {
    token: shopper.token,
    body: { lowStockThreshold: 5 },
  });
  assert.equal(customerSettings.status, 403);
});

test("inventory lists all products with low and out-of-stock summary", async () => {
  const res = await api("GET", "/api/inventory", { token: admin.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.items.length, 4);

  const summary = res.body.data.summary;
  assert.equal(summary.totalProducts, 4);
  assert.equal(summary.lowStockProducts, 2);
  assert.equal(summary.outOfStockProducts, 1);
  assert.equal(summary.lowStockThreshold, 10);

  const byId = new Map<string, any>(
    res.body.data.items.map((item: any): [string, any] => [item._id, item])
  );
  assert.equal(byId.get(String(products.plenty._id)).stockStatus, "in_stock");
  assert.equal(byId.get(String(products.low._id)).stockStatus, "low_stock");
  assert.equal(byId.get(String(products.out._id)).stockStatus, "out_of_stock");
  assert.equal(
    byId.get(String(products.inactive._id)).stockStatus,
    "low_stock"
  );
  assert.deepEqual(res.body.data.categories, ["Men", "Women"]);
});

test("inventory supports search, category and stock status filters", async () => {
  const search = await api("GET", "/api/inventory?q=linen", {
    token: admin.token,
  });
  assert.equal(search.status, 200);
  assert.equal(search.body.data.items.length, 1);
  assert.equal(search.body.data.items[0].name, "Linen Dress");

  const low = await api("GET", "/api/inventory?status=low_stock", {
    token: admin.token,
  });
  assert.equal(low.status, 200);
  assert.equal(low.body.data.items.length, 2);

  const men = await api("GET", "/api/inventory?category=Men", {
    token: admin.token,
  });
  assert.equal(men.status, 200);
  assert.equal(men.body.data.items.length, 2);

  const menOut = await api(
    "GET",
    "/api/inventory?category=Men&status=out_of_stock",
    { token: admin.token }
  );
  assert.equal(menOut.status, 200);
  assert.equal(menOut.body.data.items.length, 1);
  assert.equal(menOut.body.data.items[0].name, "Cotton Shirt");

  const invalid = await api("GET", "/api/inventory?status=unknown", {
    token: admin.token,
  });
  assert.equal(invalid.status, 400);
});

test("admins can configure the low-stock threshold", async () => {
  const initial = await api("GET", "/api/inventory/settings", {
    token: admin.token,
  });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.data.lowStockThreshold, 10);

  const updated = await api("PUT", "/api/inventory/settings", {
    token: admin.token,
    body: { lowStockThreshold: 3 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.lowStockThreshold, 3);

  const inventory = await api("GET", "/api/inventory", {
    token: admin.token,
  });
  assert.equal(inventory.status, 200);
  assert.equal(inventory.body.data.summary.lowStockThreshold, 3);
  assert.equal(inventory.body.data.summary.lowStockProducts, 1);
  assert.equal(
    inventory.body.data.items.find(
      (item: any) => item._id === String(products.low._id)
    ).stockStatus,
    "in_stock"
  );
  assert.equal(
    inventory.body.data.items.find(
      (item: any) => item._id === String(products.inactive._id)
    ).stockStatus,
    "low_stock"
  );
});

test("low-stock threshold validation", async () => {
  const negative = await api("PUT", "/api/inventory/settings", {
    token: admin.token,
    body: { lowStockThreshold: -1 },
  });
  assert.equal(negative.status, 400);

  const fractional = await api("PUT", "/api/inventory/settings", {
    token: admin.token,
    body: { lowStockThreshold: 2.5 },
  });
  assert.equal(fractional.status, 400);

  const unknown = await api("PUT", "/api/inventory/settings", {
    token: admin.token,
    body: { lowStockThreshold: 5, rogue: true },
  });
  assert.equal(unknown.status, 400);

  const zero = await api("PUT", "/api/inventory/settings", {
    token: admin.token,
    body: { lowStockThreshold: 0 },
  });
  assert.equal(zero.status, 200);
  assert.equal(zero.body.data.lowStockThreshold, 0);

  const inventory = await api("GET", "/api/inventory", {
    token: admin.token,
  });
  assert.equal(inventory.status, 200);
  assert.equal(inventory.body.data.summary.lowStockProducts, 0);
  assert.equal(
    inventory.body.data.items.find(
      (item: any) => item._id === String(products.low._id)
    ).stockStatus,
    "in_stock"
  );
});

test("stock updates reuse the product endpoint and reject negative stock", async () => {
  const restored = await api("PUT", `/api/products/${products.out._id}`, {
    token: admin.token,
    body: { stock: 8 },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.data.stock, 8);

  const inventory = await api("GET", "/api/inventory?q=Cotton", {
    token: admin.token,
  });
  assert.equal(inventory.status, 200);
  assert.equal(inventory.body.data.items[0].stock, 8);
  assert.equal(inventory.body.data.items[0].stockStatus, "in_stock");

  const negative = await api("PUT", `/api/products/${products.out._id}`, {
    token: admin.token,
    body: { stock: -1 },
  });
  assert.equal(negative.status, 400);
  const stored = await Product.findById(products.out._id);
  assert.ok(stored);
  assert.equal(stored!.stock, 8);
});

test("SKUs are generated, searchable and validated on write", async () => {
  const generated = await createProduct({
    name: "SKU Test Dress",
    category: "SKU",
    stock: 1,
  });
  assert.match(String(generated.sku), /^AP-[A-Z0-9]{8}$/);

  const bySku = await api(
    "GET",
    `/api/inventory?q=${encodeURIComponent(String(generated.sku))}`,
    { token: admin.token }
  );
  assert.equal(bySku.status, 200);
  assert.equal(bySku.body.data.items.length, 1);
  assert.equal(bySku.body.data.items[0]._id, String(generated._id));

  const created = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      name: "Custom SKU Product",
      price: 500,
      category: "SKU",
      stock: 2,
      sku: "  custom-sku_1  ",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.sku, "CUSTOM-SKU_1");

  const duplicate = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      name: "Duplicate SKU Product",
      price: 500,
      category: "SKU",
      stock: 2,
      sku: "custom-sku_1",
    },
  });
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.body.message, /SKU is already in use/);

  const invalid = await api("POST", "/api/products", {
    token: admin.token,
    body: {
      name: "Invalid SKU Product",
      price: 500,
      category: "SKU",
      stock: 2,
      sku: "bad sku!",
    },
  });
  assert.equal(invalid.status, 400);
});

test("stock adjustments support add, remove and set with movement history", async () => {
  await api("PUT", "/api/inventory/settings", {
    token: admin.token,
    body: { lowStockThreshold: 10 },
  });
  const product = await createProduct({
    name: "Adjustable Stock",
    category: "Stock",
    stock: 10,
  });

  const added = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: admin.token,
    body: {
      mode: "add",
      quantity: 5,
      reason: "Restock received",
      note: "PO-1001",
    },
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.data.product.stock, 15);
  assert.equal(added.body.data.product.stockStatus, "in_stock");
  assert.equal(added.body.data.movement.type, "adjustment");
  assert.equal(added.body.data.movement.mode, "add");
  assert.equal(added.body.data.movement.quantity, 5);
  assert.equal(added.body.data.movement.delta, 5);
  assert.equal(added.body.data.movement.previousStock, 10);
  assert.equal(added.body.data.movement.newStock, 15);
  assert.equal(added.body.data.movement.reason, "Restock received");
  assert.equal(added.body.data.movement.note, "PO-1001");
  assert.equal(String(added.body.data.movement.by), String(admin.user._id));

  const tooMany = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: admin.token,
    body: { mode: "remove", quantity: 20, reason: "Inventory correction" },
  });
  assert.equal(tooMany.status, 409);
  assert.equal((await Product.findById(product._id))!.stock, 15);

  const set = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: admin.token,
    body: { mode: "set", quantity: 3, reason: "Inventory correction" },
  });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.data.product.stock, 3);
  assert.equal(set.body.data.product.stockStatus, "low_stock");
  assert.equal(set.body.data.movement.delta, -12);
  assert.equal(set.body.data.movement.previousStock, 15);
  assert.equal(set.body.data.movement.newStock, 3);

  const noChange = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: admin.token,
    body: { mode: "set", quantity: 3, reason: "Inventory correction" },
  });
  assert.equal(noChange.status, 409);

  const badReason = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: admin.token,
    body: { mode: "add", quantity: 1, reason: "  " },
  });
  assert.equal(badReason.status, 400);

  const badQuantity = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: admin.token,
    body: { mode: "add", quantity: 0, reason: "Restock received" },
  });
  assert.equal(badQuantity.status, 400);

  const invalidId = await api("POST", "/api/inventory/not-an-id/adjust", {
    token: admin.token,
    body: { mode: "add", quantity: 1, reason: "Restock received" },
  });
  assert.equal(invalidId.status, 400);

  const customer = await api("POST", `/api/inventory/${product._id}/adjust`, {
    token: shopper.token,
    body: { mode: "add", quantity: 1, reason: "Restock received" },
  });
  assert.equal(customer.status, 403);

  const movements = await api(
    "GET",
    `/api/inventory/movements?productId=${product._id}&type=adjustment`,
    { token: admin.token }
  );
  assert.equal(movements.status, 200);
  assert.equal(movements.body.data.total, 2);
  assert.equal(movements.body.data.items.length, 2);
  assert.equal(movements.body.data.items[0].type, "adjustment");
  assert.equal(movements.body.data.items[0].product._id, String(product._id));
  assert.match(String(movements.body.data.items[0].product.sku), /^AP-/);
  assert.equal(movements.body.data.items[0].by.name, "Test User");

  const nested = await api(
    "GET",
    `/api/inventory/${product._id}/movements`,
    { token: admin.token }
  );
  assert.equal(nested.status, 200);
  assert.equal(nested.body.data.total, 2);

  const paged = await api(
    "GET",
    `/api/inventory/movements?type=adjustment&page=1&limit=1`,
    { token: admin.token }
  );
  assert.equal(paged.status, 200);
  assert.equal(paged.body.data.items.length, 1);
  assert.ok(paged.body.data.total >= 2);
  assert.equal(
    paged.body.data.totalPages,
    Math.ceil(paged.body.data.total / 1)
  );

  const badType = await api(
    "GET",
    "/api/inventory/movements?type=bogus",
    { token: admin.token }
  );
  assert.equal(badType.status, 400);
});

test("inventory pagination and sorting report accurate totals", async () => {
  const total = await Product.countDocuments({});
  const page = await api(
    "GET",
    "/api/inventory?page=2&limit=2&sort=name&order=asc",
    { token: admin.token }
  );
  assert.equal(page.status, 200);
  assert.equal(page.body.data.pagination.page, 2);
  assert.equal(page.body.data.pagination.limit, 2);
  assert.equal(page.body.data.pagination.total, total);
  assert.equal(page.body.data.pagination.totalPages, Math.ceil(total / 2));
  assert.ok(page.body.data.items.length <= 2);

  const desc = await api(
    "GET",
    "/api/inventory?sort=stock&order=desc&limit=100",
    { token: admin.token }
  );
  assert.equal(desc.status, 200);
  const stocks = desc.body.data.items.map((item: any) => item.stock);
  const sorted = [...stocks].sort((a, b) => b - a);
  assert.deepEqual(stocks, sorted);

  const badPage = await api("GET", "/api/inventory?page=0", {
    token: admin.token,
  });
  assert.equal(badPage.status, 400);

  const badSort = await api("GET", "/api/inventory?sort=rogue", {
    token: admin.token,
  });
  assert.equal(badSort.status, 400);
});

test("orders record sale and cancellation stock movements", async () => {
  const product = await createProduct({
    name: "Order Movement Product",
    category: "Stock",
    stock: 5,
  });

  const placed = await api("POST", "/api/orders", {
    body: { items: [{ productId: String(product._id), qty: 2 }] },
  });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const orderNumber = placed.body.data.orderNumber;
  assert.equal((await Product.findById(product._id))!.stock, 3);

  const saleMovements = await api(
    "GET",
    `/api/inventory/movements?productId=${product._id}&type=order`,
    { token: admin.token }
  );
  assert.equal(saleMovements.status, 200);
  assert.equal(saleMovements.body.data.total, 1);
  const sale = saleMovements.body.data.items[0];
  assert.equal(sale.reference, orderNumber);
  assert.equal(sale.delta, -2);
  assert.equal(sale.previousStock, 5);
  assert.equal(sale.newStock, 3);
  assert.equal(sale.quantity, 2);

  const cancelled = await api(
    "POST",
    `/api/orders/${orderNumber}/cancel`,
    { token: admin.token }
  );
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal((await Product.findById(product._id))!.stock, 5);

  const cancelMovements = await api(
    "GET",
    `/api/inventory/movements?productId=${product._id}&type=cancellation`,
    { token: admin.token }
  );
  assert.equal(cancelMovements.status, 200);
  assert.equal(cancelMovements.body.data.total, 1);
  const restored = cancelMovements.body.data.items[0];
  assert.equal(restored.reference, orderNumber);
  assert.equal(restored.delta, 2);
  assert.equal(restored.previousStock, 3);
  assert.equal(restored.newStock, 5);

  const all = await StockMovement.find({ product: product._id }).lean();
  assert.equal(all.length, 2);
});

test("teardown: disconnect", { concurrency: false }, async () => {
  await disconnect();
});
