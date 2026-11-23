import "./setup-env";
import "dotenv/config";

import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import app = require("../server");
import User = require("../models/User");
import Product = require("../models/Product");
import Cart = require("../models/Cart");
import Coupon = require("../models/Coupon");
import Setting = require("../models/Setting");
import Order = require("../models/Order");
import CounterModel = require("../models/Counter");
import { signAccessToken } from "../services/auth/tokens";

const TEST_DB_NAME = "allpastels_test";

let base: string | null = null;
let server: Server | null = null;
type MemoryServer = { getUri: (dbName?: string) => string; stop: () => Promise<void> };
let memoryServer: MemoryServer | null = null;

export async function connect() {
  const uri = process.env.MONGODB_URI;
  if (uri && process.env.TEST_FORCE_MEMORY !== "1") {
    try {
      await mongoose.connect(uri, {
        dbName: TEST_DB_NAME,
        serverSelectionTimeoutMS: 15000,
      });
    } catch (err) {
      await mongoose.disconnect().catch(() => {});
      console.warn(
        "# MONGODB_URI unreachable; falling back to in-memory MongoDB:",
        (err as Error).message
      );
    }
  }
  if (!mongoose.connection.readyState) {
    const { MongoMemoryReplSet } = await import("mongodb-memory-server");
    memoryServer = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    }) as unknown as MemoryServer;
    await mongoose.connect(memoryServer.getUri(TEST_DB_NAME));
  }
  await mongoose.connection.dropDatabase();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  return base;
}

export async function disconnect() {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
}

export async function api(
  method: string,
  path: string,
  { body, token, headers }: { body?: unknown; token?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, body: json };
}

export function uniqueId(len = 8) {
  return Math.random().toString(36).slice(2, 2 + len);
}

export async function seedUser({ email, admin = false }: { email?: string; admin?: boolean } = {}) {
  const suffix = uniqueId();
  const user = await User.create({
    name: "Test User",
    email: email || `user-${suffix}@example.com`,
    passwordHash: await bcrypt.hash("Str0ngPass!123", 10),
    role: admin ? "admin" : "user",
    isEmailVerified: true,
  });
  const token = signAccessToken({
    userId: String(user._id),
    emailVerified: true,
    tokenVersion: 0,
    audience: admin ? "admin" : "app",
  });
  return { user, token };
}

export async function seedProduct({ price, stock = 100 }: { price?: number; stock?: number } = {}) {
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

export async function seedCart(userId: any, items: any) {
  return Cart.findOneAndUpdate(
    { user: userId },
    { $push: { items: { $each: items } }, $setOnInsert: { user: userId } },
    { new: true, upsert: true }
  );
}

export async function seedCoupon(fields: unknown) {
  const code = `T${uniqueId(6).toUpperCase()}`;
  return Coupon.create({ ...(fields as object), code });
}

export async function setCheckoutSettings(token: string, payload: unknown) {
  const res = await api("PUT", "/api/settings/checkout", { body: payload, token });
  if (res.status !== 200) {
    throw new Error(`setCheckoutSettings failed: ${JSON.stringify(res.body)}`);
  }
  return res.body.data;
}

export function validAddress() {
  return {
    fullName: "Test Buyer",
    line1: "12 Pastel Lane",
    line2: "",
    city: "Pune",
    state: "MH",
    postalCode: "411001",
    country: "India",
    phone: "+91 9876543210",
  };
}

export { Order, CounterModel as Counter, Setting };
