// Shared bootstrap for node:test suites. Connects to an isolated test
// database on the configured Atlas cluster when it is reachable, otherwise
// falls back to an in-memory MongoDB (real mongod binary, replica-set mode so
// the transactional code paths stay exercised). Starts the express app on an
// ephemeral port and exposes JSON fetch helpers plus seeded-entity helpers.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret_0123456789abcdef";
process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || "";
process.env.ORDER_EMAILS_DISABLED = "1";

const mongoose = require("mongoose");
require("dotenv").config();
const app = require("../server");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Product = require("../models/Product");
const Cart = require("../models/Cart");
const Coupon = require("../models/Coupon");
const Setting = require("../models/Setting");
const Order = require("../models/Order");
const CounterModel = require("../models/Counter");

const TEST_DB_NAME = "allpastels_test";

let base = null;
let server = null;
let memoryServer = null;

async function connect() {
  // Preferred: the configured Atlas cluster (matches production topology).
  const uri = process.env.MONGODB_URI;
  if (uri && process.env.TEST_FORCE_MEMORY !== "1") {
    try {
      await mongoose.connect(uri, {
        dbName: TEST_DB_NAME,
        serverSelectionTimeoutMS: 15000,
      });
    } catch (err) {
      // e.g. IP whitelist / network failure — fall through to the in-memory
      // replica set so the suite never depends on remote availability.
      await mongoose.disconnect().catch(() => {});
      console.warn(
        "# MONGODB_URI unreachable; falling back to in-memory MongoDB:",
        err.message
      );
    }
  }
  if (!mongoose.connection.readyState) {
    // A single-member replica set: exposes setName so transactions and
    // retryable writes behave like the production Atlas deployment.
    const { MongoMemoryReplSet } = require("mongodb-memory-server");
    memoryServer = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    });
    await mongoose.connect(memoryServer.getUri(TEST_DB_NAME));
  }
  await mongoose.connection.dropDatabase();
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  return base;
}

async function disconnect() {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (_) {}
  return { status: res.status, body: json };
}

function uniqueId(len = 8) {
  return Math.random().toString(36).slice(2, 2 + len);
}

// Seeds a user (optionally admin) and returns { userId, token }.
async function seedUser({ email, admin = false } = {}) {
  const suffix = uniqueId();
  const user = await User.create({
    name: "Test User",
    email: email || `user-${suffix}@example.com`,
    passwordHash: await bcrypt.hash("Str0ngPass!123", 10),
    role: admin ? "admin" : "user",
    isEmailVerified: true,
  });
  const token = jwt.sign(
    { sub: String(user._id), emailVerified: true },
    process.env.JWT_SECRET,
    { expiresIn: "1h" }
  );
  return { user, token };
}

async function seedProduct({ price, stock = 100 } = {}) {
  const product = await Product.create({
    name: `Product-${uniqueId()}`,
    description: "",
    price,
    category: "pastel",
    images: [],
    stock,
    sizes: [],
    isActive: true,
  });
  return product;
}

async function seedCart(userId, items) {
  // One cart per user (unique index) — append to the existing cart if present.
  return Cart.findOneAndUpdate(
    { user: userId },
    { $push: { items: { $each: items } }, $setOnInsert: { user: userId } },
    { new: true, upsert: true }
  );
}

async function seedCoupon(fields) {
  const code = `T${uniqueId(6).toUpperCase()}`;
  return Coupon.create({ ...fields, code });
}

// Sets checkout settings through the admin API (exercises the real endpoint).
async function setCheckoutSettings(token, payload) {
  const res = await api("PUT", "/api/settings/checkout", { body: payload, token });
  if (res.status !== 200) {
    throw new Error(`setCheckoutSettings failed: ${JSON.stringify(res.body)}`);
  }
  return res.body.data;
}

const validAddress = () => ({
  fullName: "Test Buyer",
  line1: "12 Pastel Lane",
  line2: "",
  city: "Pune",
  state: "MH",
  postalCode: "411001",
  country: "India",
  phone: "+91 9876543210",
});

module.exports = {
  connect,
  disconnect,
  api,
  seedUser,
  seedProduct,
  seedCart,
  seedCoupon,
  setCheckoutSettings,
  validAddress,
  Order,
  Counter: CounterModel,
  Setting,
};
