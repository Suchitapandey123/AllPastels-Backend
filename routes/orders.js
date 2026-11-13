const express = require("express");
const crypto = require("crypto");
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");
const Product = require("../models/Product");
const OrderModule = require("../models/Order");
const User = require("../models/User");
const Cart = require("../models/Cart");
const Coupon = require("../models/Coupon");
const { getNextOrderNumber } = require("../utils/orderNumber");
const {
  round2,
  getCheckoutSettings,
  validateCouponState,
  validateCouponForOrder,
  computePricing,
} = require("../utils/pricing");
const { authRequired, optionalAuth, requireAdmin } = require("../middleware/auth");
const {
  notifyOrderCreated,
  notifyOrderStatusChanged,
} = require("../utils/orderNotifications");

const Order = OrderModule;
const {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
} = OrderModule;

const router = express.Router();

function isTransactionNotSupportedError(err) {
  const msg = (err && err.message) || "";
  return (
    msg.includes("Transaction numbers are only allowed on a replica set") ||
    msg.includes("replica set") ||
    err.code === 20
  );
}

// ---------------------------------------------------------------------------
// Request validation helpers
// ---------------------------------------------------------------------------
const ADDRESS_RULES = {
  fullName: { required: true, max: 100 },
  line1: { required: true, max: 200 },
  line2: { required: false, max: 200 },
  city: { required: true, max: 100 },
  state: { required: false, max: 100 },
  postalCode: { required: true, max: 20, pattern: /^[A-Za-z0-9][A-Za-z0-9\- ]*$/ },
  country: { required: true, max: 60 },
  phone: { required: false, max: 20, pattern: /^[+]?[0-9()\- ]*$/ },
};

function validateShippingAddress(address) {
  if (!address || typeof address !== "object" || Array.isArray(address)) {
    return { error: "shippingAddress object is required" };
  }
  for (const key of Object.keys(address)) {
    if (!ADDRESS_RULES[key]) {
      return { error: `Unknown address field: ${key}` };
    }
  }
  const values = {};
  for (const [key, rule] of Object.entries(ADDRESS_RULES)) {
    const raw = address[key];
    if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
      if (rule.required) {
        return { error: `${key} is required` };
      }
      continue;
    }
    if (typeof raw !== "string") {
      return { error: `${key} must be a string` };
    }
    const trimmed = raw.trim();
    if (trimmed.length > rule.max) {
      return { error: `${key} must be at most ${rule.max} characters` };
    }
    if (rule.pattern && !rule.pattern.test(trimmed)) {
      return { error: `Invalid ${key}` };
    }
    values[key] = trimmed;
  }
  return { values };
}

function isValidEmail(value) {
  return (
    typeof value === "string" &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim())
  );
}

function normalizeEmail(value) {
  return String(value).toLowerCase().trim();
}

function normalizeSize(value) {
  if (value === undefined || value === null || value === "") return { size: "" };
  if (typeof value !== "string") return { error: "size must be a string" };
  const size = value.trim();
  if (size.length > 40) return { error: "size must be at most 40 characters" };
  return { size };
}

function extractIdempotencyKey(req) {
  const header = req.get ? req.get("Idempotency-Key") : undefined;
  const bodyKey = req.body ? req.body.idempotencyKey : undefined;
  const raw = header || bodyKey;
  if (raw === undefined || raw === null || raw === "") return { key: null };
  if (typeof raw !== "string") {
    return { error: "Idempotency-Key must be a string" };
  }
  const key = raw.trim();
  if (key.length < 8 || key.length > 120) {
    return { error: "Idempotency-Key must be between 8 and 120 characters" };
  }
  return { key };
}

function extractPaymentMethod(req) {
  const raw = req.body ? req.body.paymentMethod : undefined;
  if (raw === undefined || raw === null || raw === "") {
    return { method: "cod" };
  }
  if (typeof raw !== "string" || !PAYMENT_METHODS.includes(raw)) {
    return { error: "paymentMethod must be 'cod' or 'online'" };
  }
  return { method: raw };
}

// Imports a coupon only from its code string. Every other coupon property
// comes from the database; clients cannot influence type, value or limits.
function extractCouponCode(req) {
  const { couponCode } = req.body || {};
  if (couponCode === undefined || couponCode === null) {
    return { code: null };
  }
  if (typeof couponCode !== "string" || couponCode.trim() === "") {
    return { error: "couponCode must be a non-empty string" };
  }
  if (couponCode.trim().length > 30) {
    return { error: "Invalid coupon code" };
  }
  return { code: couponCode.trim().toUpperCase() };
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return { error: "items array is required" };
  }
  const normalized = [];
  const seen = new Set();
  for (const it of items) {
    if (
      !it ||
      typeof it !== "object" ||
      !it.productId ||
      !Number.isInteger(it.qty) ||
      it.qty <= 0
    ) {
      return {
        error: "Each item requires productId and a positive integer qty",
      };
    }
    if (!mongoose.Types.ObjectId.isValid(it.productId)) {
      return { error: "Invalid productId" };
    }
    const sizeResult = normalizeSize(it.size);
    if (sizeResult.error) return { error: sizeResult.error };
    // A product may appear once per size/variant. Reject only exact duplicate
    // product+size lines so a cart with multiple sizes remains valid.
    const dedupeKey = `${it.productId}:${sizeResult.size}`;
    if (seen.has(dedupeKey)) {
      return { error: "Duplicate product and size in items" };
    }
    seen.add(dedupeKey);
    normalized.push({
      productId: it.productId,
      qty: it.qty,
      size: sizeResult.size,
    });
  }
  return { items: normalized };
}

// Loads the coupon document by code (null when no code supplied) and validates
// its state and order-dependent rules against the server-computed subtotal.
async function resolveCoupon(code, subtotal, orderUserId) {
  if (!code) {
    return { coupon: null };
  }
  const couponDoc = await Coupon.findOne({ code });
  const state = validateCouponState(couponDoc);
  if (state.error) {
    return state;
  }
  return validateCouponForOrder(couponDoc, subtotal, orderUserId);
}

async function estimateSubtotal(normalized) {
  const productDocs = await Product.find({
    _id: { $in: normalized.map((n) => n.productId) },
  }).select("_id price");
  const byId = new Map(productDocs.map((p) => [String(p._id), p]));
  let subtotal = 0;
  for (const { productId, qty } of normalized) {
    const doc = byId.get(String(productId));
    if (!doc) {
      return { missing: true };
    }
    subtotal += doc.price * qty;
  }
  return { missing: false, subtotal: round2(subtotal) };
}

// Resolves the customer contact snapshot. Signed-in customers always use the
// registered account email; guests use the email supplied at checkout.
async function resolveCustomer({ orderUserId, address, bodyEmail }) {
  if (orderUserId) {
    const user = await User.findById(orderUserId).select("name email");
    if (!user) {
      return { error: "User account not found", status: 401 };
    }
    return {
      customerName: user.name || (address ? address.fullName : ""),
      customerEmail: user.email,
      customerPhone: address && address.phone ? address.phone : "",
    };
  }

  const raw = bodyEmail === undefined ? "" : bodyEmail;
  if (raw !== "" && raw !== null && !isValidEmail(raw)) {
    return { error: "A valid customerEmail is required", status: 400 };
  }
  return {
    customerName: address ? address.fullName : "",
    customerEmail: raw ? normalizeEmail(raw) : "",
    customerPhone: address && address.phone ? address.phone : "",
  };
}

// ---------------------------------------------------------------------------
// Order creation with atomic stock deduction
// ---------------------------------------------------------------------------

// Atomic product-level stock deduction with order creation. Tries a replica-set
// transaction first; falls back to sequential atomic decrements with
// compensation. Shared by POST /api/orders and POST /api/orders/checkout.
async function createOrderWithStock(normalized, orderUserId, extraOrderFields, pricingCtx) {
  const couponDoc = pricingCtx && pricingCtx.couponDoc ? pricingCtx.couponDoc : null;
  const settings =
    pricingCtx && pricingCtx.settings
      ? pricingCtx.settings
      : {
          shipping: { flatRate: 0, freeShippingThreshold: null },
          tax: { ratePercent: 0 },
        };

  const consumeCouponOnce = async (session) => {
    if (!couponDoc) {
      return false;
    }
    const cond =
      couponDoc.usageLimit !== null
        ? { _id: couponDoc._id, isActive: true, usedCount: { $lt: couponDoc.usageLimit } }
        : { _id: couponDoc._id, isActive: true };
    const bumped = await Coupon.findOneAndUpdate(
      cond,
      { $inc: { usedCount: 1 } },
      { new: true, session }
    );
    if (!bumped) {
      const err = new Error("This coupon has reached its total usage limit");
      err.code = "COUPON_USAGE_LIMIT";
      throw err;
    }
    return true;
  };

  const releaseCouponOnce = async () => {
    if (!couponDoc) {
      return;
    }
    try {
      await Coupon.updateOne({ _id: couponDoc._id }, { $inc: { usedCount: -1 } });
    } catch (_) {
      // Best-effort; order creation already failed at this point.
    }
  };

  const computeOrderMoney = (orderItemsArr) => {
    const subtotal = orderItemsArr.reduce(
      (sum, it) => sum + it.priceAtPurchase * it.qty,
      0
    );
    const pricing = computePricing({ subtotal, couponDoc, settings });
    if (couponDoc && pricing.subtotal < couponDoc.minOrderAmount) {
      const err = new Error(
        `This coupon requires a minimum order of ${couponDoc.minOrderAmount}`
      );
      err.code = "COUPON_MIN_ORDER_NOT_MET";
      throw err;
    }
    return pricing;
  };

  const buildOrderDoc = (orderNumber, orderItemsArr, pricing) => {
    const orderDoc = {
      orderNumber,
      items: orderItemsArr,
      subtotal: pricing.subtotal,
      discount: pricing.discount,
      shipping: pricing.shipping,
      tax: pricing.tax,
      total: pricing.total,
    };
    if (pricing.couponSnapshot) {
      orderDoc.coupon = pricing.couponSnapshot;
    }
    orderDoc.shippingMethod = pricing.shippingSnapshot;
    orderDoc.taxRatePercent = pricing.taxRatePercent;
    orderDoc.statusHistory = [{ status: "placed", by: orderUserId || null }];
    if (orderUserId) {
      orderDoc.user = orderUserId;
    }
    if (extraOrderFields) {
      Object.assign(orderDoc, extraOrderFields);
    }
    return orderDoc;
  };

  let session = null;
  try {
    session = await mongoose.startSession();
  } catch (e) {
    session = null;
  }

  const attemptTransaction = async () => {
    let createdOrder = null;
    await session.withTransaction(async () => {
      const orderItems = [];

      for (const { productId, qty, size } of normalized) {
        const updated = await Product.findOneAndUpdate(
          { _id: productId, isActive: true, stock: { $gte: qty } },
          { $inc: { stock: -qty } },
          { new: true, session }
        );
        if (!updated) {
          const exists = await Product.findById(productId).session(session);
          if (!exists || !exists.isActive) {
            const err = new Error(`Product not found: ${productId}`);
            err.code = "PRODUCT_NOT_FOUND";
            throw err;
          }
          const err = new Error(`Insufficient stock for product: ${productId}`);
          err.code = "INSUFFICIENT_STOCK";
          throw err;
        }
        orderItems.push({
          product: updated._id,
          qty,
          priceAtPurchase: updated.price,
          size: size || "",
        });
      }

      await consumeCouponOnce(session);

      const pricing = computeOrderMoney(orderItems);
      const orderNumber = await getNextOrderNumber(session);
      const orderDoc = buildOrderDoc(orderNumber, orderItems, pricing);
      const orders = await Order.create([orderDoc], { session });
      createdOrder = orders[0];
    });
    return createdOrder;
  };

  const attemptCompensating = async () => {
    const decremented = [];
    const orderItems = [];
    let couponConsumed = false;
    try {
      for (const { productId, qty, size } of normalized) {
        const updated = await Product.findOneAndUpdate(
          { _id: productId, isActive: true, stock: { $gte: qty } },
          { $inc: { stock: -qty } },
          { new: true }
        );
        if (!updated) {
          const exists = await Product.findById(productId);
          if (!exists || !exists.isActive) {
            const err = new Error(`Product not found: ${productId}`);
            err.code = "PRODUCT_NOT_FOUND";
            throw err;
          }
          const err = new Error(`Insufficient stock for product: ${productId}`);
          err.code = "INSUFFICIENT_STOCK";
          throw err;
        }
        decremented.push({ productId, qty });
        orderItems.push({
          product: updated._id,
          qty,
          priceAtPurchase: updated.price,
          size: size || "",
        });
      }

      couponConsumed = await consumeCouponOnce(null);
      const pricing = computeOrderMoney(orderItems);
      const orderNumber = await getNextOrderNumber(null);
      const orderDoc = buildOrderDoc(orderNumber, orderItems, pricing);
      const created = await Order.create(orderDoc);
      return created;
    } catch (err) {
      for (const d of decremented) {
        try {
          await Product.findByIdAndUpdate(d.productId, { $inc: { stock: d.qty } });
        } catch (_) {
          // Best-effort rollback; original error takes precedence.
        }
      }
      if (couponConsumed) {
        await releaseCouponOnce();
      }
      throw err;
    }
  };

  try {
    if (session) {
      try {
        return await attemptTransaction();
      } catch (err) {
        if (isTransactionNotSupportedError(err)) {
          return await attemptCompensating();
        }
        throw err;
      } finally {
        try {
          await session.endSession();
        } catch (_) {}
      }
    }
    return await attemptCompensating();
  } catch (err) {
    try {
      if (session) await session.endSession();
    } catch (_) {}
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------
function respondOrderError(res, err) {
  if (err.code === "INSUFFICIENT_STOCK") {
    res.status(409).json({ success: false, message: err.message });
    return true;
  }
  if (err.code === "PRODUCT_NOT_FOUND") {
    res.status(404).json({ success: false, message: err.message });
    return true;
  }
  if (err.code === "ORDER_CAPACITY_EXHAUSTED") {
    res.status(409).json({ success: false, message: err.message });
    return true;
  }
  const couponConflictCodes = new Set(["COUPON_USAGE_LIMIT"]);
  const couponValidationCodes = new Set([
    "COUPON_NOT_FOUND",
    "COUPON_INACTIVE",
    "COUPON_EXPIRED",
    "COUPON_MIN_ORDER_NOT_MET",
    "COUPON_REQUIRES_ACCOUNT",
    "COUPON_FIRST_ORDER_ONLY",
    "COUPON_PER_USER_LIMIT",
  ]);
  if (couponConflictCodes.has(err.code)) {
    res.status(409).json({ success: false, message: err.message });
    return true;
  }
  if (couponValidationCodes.has(err.code)) {
    res.status(400).json({ success: false, message: err.message });
    return true;
  }
  if (err.name === "ValidationError") {
    res.status(400).json({ success: false, message: err.message });
    return true;
  }
  if (err.code === 11000) {
    res.status(409).json({ success: false, message: "Order number conflict, please retry" });
    return true;
  }
  res.status(500).json({ success: false, message: "Failed to create order" });
  return true;
}

function respondCouponError(res, couponFailure) {
  if (!couponFailure || !couponFailure.error) {
    return false;
  }
  const status = couponFailure.code === "COUPON_USAGE_LIMIT" ? 409 : 400;
  res.status(status).json({ success: false, message: couponFailure.error });
  return true;
}

async function populatedOrder(order) {
  if (!order) return order;
  try {
    return await order.populate("items.product");
  } catch (_) {
    return order;
  }
}

// Customer-facing responses must never include internal admin notes or the
// raw idempotency key.
function customerOrderView(order) {
  const plain = order && order.toObject ? order.toObject() : order;
  if (!plain || typeof plain !== "object") return plain;
  delete plain.adminNotes;
  delete plain.idempotencyKey;
  return plain;
}

function sendCreated(order) {
  Promise.resolve()
    .then(() => notifyOrderCreated(order))
    .catch((err) => {
      // Email failures are audited inside the notifier; never fail the order.
      console.error("[orders] order notification failed:", err && err.message);
    });
}

function sendStatusChanged(order, previousStatus) {
  Promise.resolve()
    .then(() => notifyOrderStatusChanged(order, previousStatus))
    .catch((err) => {
      console.error("[orders] status notification failed:", err && err.message);
    });
}

async function findReplay(idempotencyKey) {
  if (!idempotencyKey) return null;
  return Order.findOne({ idempotencyKey }).populate("items.product");
}

async function replayResponse(res, existing) {
  return res.status(200).json({
    success: true,
    data: customerOrderView(existing),
    replayed: true,
  });
}

// ---------------------------------------------------------------------------
// Order management: status transitions, cancellation and access control.
// ---------------------------------------------------------------------------
const STATUS_TRANSITIONS = {
  placed: ["confirmed", "processing", "shipped", "delivered", "cancelled", "payment_failed"],
  confirmed: ["processing", "shipped", "delivered", "cancelled"],
  processing: ["shipped", "delivered", "cancelled"],
  shipped: ["delivered", "cancelled"],
  delivered: ["refunded"],
  cancelled: [],
  payment_failed: ["cancelled"],
  refunded: [],
};
const ONLINE_FULFILMENT_STATUSES = new Set([
  "confirmed",
  "processing",
  "shipped",
  "delivered",
]);

// Users may cancel before dispatch; admins may also cancel in-flight orders.
const USER_CANCELLABLE = ["placed", "confirmed", "processing"];
const ADMIN_CANCELLABLE = [
  "placed",
  "confirmed",
  "processing",
  "shipped",
  "payment_failed",
];

async function resolveAdmin(req) {
  if (!req.user || !req.user.sub) {
    return null;
  }
  const user = await User.findById(req.user.sub).select("+role +isEmailVerified");
  if (!user || !user.isEmailVerified || user.role !== "admin") {
    return null;
  }
  return user;
}

// Restores one unit of stock per item qty. Best-effort: products hard-deleted
// outside the API keep their order references but are simply skipped.
async function restoreOrderStock(orderItems, session = null) {
  const options = session ? { session } : {};
  for (const item of orderItems) {
    try {
      await Product.findByIdAndUpdate(item.product, { $inc: { stock: item.qty } }, options);
    } catch (err) {
      if (session) {
        throw err;
      }
    }
  }
}

// Atomically flips the order to a terminal state (cancelled / payment_failed)
// guarded on the current status and stockRestored flag, restoring item stock
// exactly once. Mirrors the deduction structure: transaction first, with a
// compensating fallback.
async function terminalStatusWithStockRestore({
  order,
  allowedFrom,
  targetStatus,
  paymentStatus,
  actorUserId,
  note,
}) {
  let session = null;
  try {
    session = await mongoose.startSession();
  } catch (_) {
    session = null;
  }

  const alreadyRestored = order.stockRestored === true;
  const filter = {
    _id: order._id,
    status: { $in: allowedFrom },
  };
  if (!alreadyRestored) {
    filter.stockRestored = { $ne: true };
  }
  const set = { status: targetStatus, stockRestored: true };
  if (paymentStatus) set.paymentStatus = paymentStatus;
  const historyEntry = { status: targetStatus, by: actorUserId || null };
  if (note) historyEntry.note = note;
  const update = {
    $set: set,
    $push: { statusHistory: historyEntry },
  };

  const attemptTransaction = async () => {
    let updated = null;
    await session.withTransaction(async () => {
      updated = await Order.findOneAndUpdate(filter, update, {
        new: true,
        session,
      });
      if (!updated || alreadyRestored) {
        return;
      }
      await restoreOrderStock(order.items, session);
    });
    if (!updated) {
      const err = new Error("Order can no longer be updated in its current state");
      err.code = "CANCEL_CONFLICT";
      throw err;
    }
    return updated;
  };

  const attemptFallback = async () => {
    const updated = await Order.findOneAndUpdate(filter, update, { new: true });
    if (!updated) {
      const err = new Error("Order can no longer be updated in its current state");
      err.code = "CANCEL_CONFLICT";
      throw err;
    }
    if (!alreadyRestored) {
      await restoreOrderStock(order.items, null);
    }
    return updated;
  };

  try {
    if (session) {
      try {
        return await attemptTransaction();
      } catch (err) {
        if (isTransactionNotSupportedError(err)) {
          return await attemptFallback();
        }
        throw err;
      } finally {
        try {
          await session.endSession();
        } catch (_) {}
      }
    }
    return await attemptFallback();
  } catch (err) {
    try {
      if (session) await session.endSession();
    } catch (_) {}
    throw err;
  }
}

async function cancelOrderWithStockRestore(order, allowedFrom, actorUserId) {
  return terminalStatusWithStockRestore({
    order,
    allowedFrom,
    targetStatus: "cancelled",
    actorUserId,
  });
}

async function authorizeOrderAccess(req, order, { forCancellation = false } = {}) {
  if (!order) {
    return { error: "Order not found", status: 404 };
  }
  const isOwner = !!(req.user && String(req.user.sub) === String(order.user));
  if (isOwner) {
    return { ok: true, isAdmin: false };
  }
  const admin = await resolveAdmin(req);
  if (admin) {
    return { ok: true, isAdmin: true };
  }
  if (!req.user || !req.user.sub) {
    if (!order.user) {
      return forCancellation
        ? { error: "Guest orders can only be cancelled by an administrator", status: 403 }
        : { ok: true, isAdmin: false };
    }
    return { error: "Authorization token required", status: 401 };
  }
  return { error: "Not authorized to access this order", status: 403 };
}

// ---------------------------------------------------------------------------
// POST /api/orders - guest or authenticated direct checkout
// ---------------------------------------------------------------------------
router.post("/", optionalAuth, async (req, res) => {
  const body = req.body || {};
  const normalizedResult = normalizeItems(body.items);
  if (normalizedResult.error) {
    return res.status(400).json({ success: false, message: normalizedResult.error });
  }
  const normalized = normalizedResult.items;

  const extracted = extractCouponCode(req);
  if (extracted.error) {
    return res.status(400).json({ success: false, message: extracted.error });
  }

  const idem = extractIdempotencyKey(req);
  if (idem.error) {
    return res.status(400).json({ success: false, message: idem.error });
  }

  const payment = extractPaymentMethod(req);
  if (payment.error) {
    return res.status(400).json({ success: false, message: payment.error });
  }

  let address = null;
  if (body.shippingAddress !== undefined) {
    const addr = validateShippingAddress(body.shippingAddress);
    if (addr.error) {
      return res.status(400).json({ success: false, message: addr.error });
    }
    address = addr.values;
  }

  let orderUserId = null;
  if (req.user && req.user.sub) {
    const tokenUser = await User.findById(req.user.sub).select("_id");
    if (!tokenUser) {
      return res.status(401).json({ success: false, message: "User account not found" });
    }
    orderUserId = tokenUser._id;
  }

  const customer = await resolveCustomer({
    orderUserId,
    address,
    bodyEmail: body.customerEmail,
  });
  if (customer.error) {
    return res.status(customer.status || 400).json({ success: false, message: customer.error });
  }

  try {
    const replay = await findReplay(idem.key);
    if (replay) return replayResponse(res, replay);

    const settings = await getCheckoutSettings();
    const estimate = await estimateSubtotal(normalized);
    let couponDoc = null;
    if (!estimate.missing) {
      const couponFailure = await resolveCoupon(extracted.code, estimate.subtotal, orderUserId);
      if (respondCouponError(res, couponFailure)) {
        return;
      }
      couponDoc = extracted.code ? await Coupon.findOne({ code: extracted.code }) : null;
    }

    const extraOrderFields = {
      customerName: customer.customerName,
      customerEmail: customer.customerEmail,
      customerPhone: customer.customerPhone,
      paymentMethod: payment.method,
      paymentStatus: "pending",
    };
    if (address) extraOrderFields.shippingAddress = address;
    if (idem.key) extraOrderFields.idempotencyKey = idem.key;

    const order = await createOrderWithStock(normalized, orderUserId, extraOrderFields, {
      couponDoc,
      settings,
    });
    const populated = await populatedOrder(order);
    res.status(201).json({ success: true, data: customerOrderView(populated) });
    sendCreated(order);
    return;
  } catch (err) {
    if (idem.key && err && err.code === 11000) {
      const existing = await findReplay(idem.key);
      if (existing) return replayResponse(res, existing);
    }
    respondOrderError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/checkout - cart-based checkout for authenticated users
// ---------------------------------------------------------------------------
router.post("/checkout", authRequired, async (req, res) => {
  const body = req.body || {};
  const { shippingAddress } = body;
  const addr = validateShippingAddress(shippingAddress);
  if (addr.error) {
    return res.status(400).json({ success: false, message: addr.error });
  }

  const extracted = extractCouponCode(req);
  if (extracted.error) {
    return res.status(400).json({ success: false, message: extracted.error });
  }

  const idem = extractIdempotencyKey(req);
  if (idem.error) {
    return res.status(400).json({ success: false, message: idem.error });
  }

  const payment = extractPaymentMethod(req);
  if (payment.error) {
    return res.status(400).json({ success: false, message: payment.error });
  }

  try {
    const tokenUser = await User.findById(req.user.sub).select("_id");
    if (!tokenUser) {
      return res.status(401).json({ success: false, message: "User account not found" });
    }

    const replay = await findReplay(idem.key);
    if (replay) {
      if (String(replay.user) !== String(tokenUser._id)) {
        return res.status(409).json({ success: false, message: "Idempotency key already used" });
      }
      return replayResponse(res, replay);
    }

    const cart = await Cart.findOne({ user: tokenUser._id });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ success: false, message: "Cart is empty" });
    }

    const normalized = cart.items.map((i) => ({
      productId: i.productId,
      qty: i.qty,
      size: i.size || "",
    }));
    const settings = await getCheckoutSettings();
    const estimate = await estimateSubtotal(normalized);

    let couponFailure = null;
    let couponDoc = null;
    if (!estimate.missing) {
      const couponResult = await resolveCoupon(extracted.code, estimate.subtotal, tokenUser._id);
      if (couponResult.error) {
        couponFailure = couponResult;
      } else {
        couponDoc = extracted.code ? couponResult.coupon : null;
      }
    }

    if (couponFailure) {
      return void respondCouponError(res, couponFailure);
    }

    const customer = await resolveCustomer({
      orderUserId: tokenUser._id,
      address: addr.values,
      bodyEmail: body.customerEmail,
    });
    if (customer.error) {
      return res
        .status(customer.status || 400)
        .json({ success: false, message: customer.error });
    }

    const extraOrderFields = {
      shippingAddress: addr.values,
      customerName: customer.customerName,
      customerEmail: customer.customerEmail,
      customerPhone: customer.customerPhone,
      paymentMethod: payment.method,
      paymentStatus: "pending",
    };
    if (idem.key) extraOrderFields.idempotencyKey = idem.key;

    const order = await createOrderWithStock(
      normalized,
      tokenUser._id,
      extraOrderFields,
      { couponDoc, settings }
    );

    const productDocs = await Product.find({
      _id: { $in: order.items.map((i) => i.product) },
    }).select("_id name");
    const namesById = new Map(productDocs.map((p) => [String(p._id), p.name]));
    const summary = {
      items: order.items.map((it) => ({
        productId: it.product,
        name: namesById.get(String(it.product)) || null,
        price: it.priceAtPurchase,
        qty: it.qty,
        size: it.size || "",
        lineTotal: round2(it.priceAtPurchase * it.qty),
      })),
      subtotal: order.subtotal,
      discount: order.discount,
      shipping: order.shipping,
      tax: order.tax,
      total: order.total,
      coupon: order.coupon
        ? {
            code: order.coupon.code,
            type: order.coupon.type,
            value: order.coupon.value,
            amount: order.coupon.amount,
          }
        : null,
      shippingMethod: order.shippingMethod,
      taxRatePercent: order.taxRatePercent,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
    };

    try {
      await Cart.updateOne(
        { _id: cart._id },
        { $pull: { items: { productId: { $in: normalized.map((n) => n.productId) } } } }
      );
    } catch (_) {}

    const populated = await populatedOrder(order);
    res.status(201).json({
      success: true,
      data: customerOrderView(populated),
      summary,
    });
    sendCreated(order);
    return;
  } catch (err) {
    if (idem.key && err && err.code === 11000) {
      const existing = await findReplay(idem.key);
      if (existing) return replayResponse(res, existing);
    }
    respondOrderError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/preview - public coupon/pricing preview (no order created)
// ---------------------------------------------------------------------------
// Powers the checkout page's live coupon display. Items are priced from the
// database exactly like checkout, but nothing is reserved, charged or consumed.
const previewLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      message: "Too many coupon checks, please wait a moment.",
    });
  },
});

router.post("/preview", previewLimiter, optionalAuth, async (req, res) => {
  const body = req.body || {};
  const normalizedResult = normalizeItems(body.items);
  if (normalizedResult.error) {
    return res.status(400).json({ success: false, message: normalizedResult.error });
  }
  const normalized = normalizedResult.items;

  const extracted = extractCouponCode(req);
  if (extracted.error) {
    return res.status(400).json({ success: false, message: extracted.error });
  }

  let orderUserId = null;
  if (req.user && req.user.sub) {
    const tokenUser = await User.findById(req.user.sub).select("_id");
    if (!tokenUser) {
      return res.status(401).json({ success: false, message: "User account not found" });
    }
    orderUserId = tokenUser._id;
  }

  try {
    const settings = await getCheckoutSettings();
    const estimate = await estimateSubtotal(normalized);
    if (estimate.missing) {
      return res.status(404).json({
        success: false,
        message: "Some items in your bag are no longer available.",
      });
    }

    let couponDoc = null;
    if (extracted.code) {
      const couponResult = await resolveCoupon(
        extracted.code,
        estimate.subtotal,
        orderUserId
      );
      if (respondCouponError(res, couponResult)) {
        return;
      }
      couponDoc = couponResult.coupon;
      if (
        couponDoc &&
        couponDoc.usageLimit !== null &&
        couponDoc.usedCount >= couponDoc.usageLimit
      ) {
        return res.status(409).json({
          success: false,
          message: "This coupon has reached its total usage limit",
        });
      }
    }

    const pricing = computePricing({
      subtotal: estimate.subtotal,
      couponDoc,
      settings,
    });

    return res.json({
      success: true,
      data: {
        subtotal: pricing.subtotal,
        discount: pricing.discount,
        shipping: pricing.shipping,
        shippingFree: pricing.shippingFree,
        taxRatePercent: pricing.taxRatePercent,
        tax: pricing.tax,
        total: pricing.total,
        coupon: pricing.couponSnapshot,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to preview pricing" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/lookup - secure guest order lookup (order number + email)
// ---------------------------------------------------------------------------
const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      message: "Too many lookup attempts, please try again later.",
    });
  },
});

router.post("/lookup", lookupLimiter, async (req, res) => {
  const { orderNumber, email } = req.body || {};
  if (
    typeof orderNumber !== "string" ||
    !/^AP-\d{5}$/.test(orderNumber.trim()) ||
    !isValidEmail(email)
  ) {
    return res.status(400).json({
      success: false,
      message: "A valid order number and email address are required",
    });
  }
  try {
    const order = await Order.findOne({ orderNumber: orderNumber.trim() }).populate(
      "items.product"
    );
    // Account orders and non-matching emails both return the same generic 404
    // so order numbers cannot be enumerated.
    if (
      !order ||
      order.user ||
      !order.customerEmail ||
      normalizeEmail(email) !== normalizeEmail(order.customerEmail)
    ) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    return res.json({ success: true, data: customerOrderView(order) });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to look up order" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/orders - admin list with search / status / payment / date filters
// ---------------------------------------------------------------------------
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDateRange(fromRaw, toRaw) {
  const parseOne = (raw, endOfDay) => {
    if (typeof raw !== "string" || !raw.trim()) return { value: null };
    const rawValue = raw.trim();
    const date = new Date(rawValue);
    if (Number.isNaN(date.getTime())) return { error: "Invalid date filter" };
    // Date-only values are interpreted as whole local days.
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawValue)) {
      if (endOfDay) date.setUTCHours(23, 59, 59, 999);
      else date.setUTCHours(0, 0, 0, 0);
    }
    return { value: date };
  };
  const from = parseOne(fromRaw, false);
  if (from.error) return from;
  const to = parseOne(toRaw, true);
  if (to.error) return to;
  if (from.value && to.value && from.value.getTime() > to.value.getTime()) {
    return { error: "The date range is invalid" };
  }
  return { from: from.value, to: to.value };
}

router.get("/", requireAdmin, async (req, res) => {
  const filter = {};
  const { q, status, paymentStatus, from, to } = req.query;

  if (status !== undefined) {
    if (!ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status filter" });
    }
    filter.status = status;
  }

  if (paymentStatus !== undefined) {
    if (!PAYMENT_STATUSES.includes(paymentStatus)) {
      return res.status(400).json({ success: false, message: "Invalid paymentStatus filter" });
    }
    filter.paymentStatus = paymentStatus;
  }

  if (q !== undefined) {
    if (typeof q !== "string" || q.trim().length > 100) {
      return res.status(400).json({ success: false, message: "Invalid search term" });
    }
    const needle = q.trim();
    if (needle) {
      const rx = new RegExp(escapeRegex(needle), "i");
      filter.$or = [
        { orderNumber: rx },
        { customerName: rx },
        { customerEmail: rx },
        { "shippingAddress.fullName": rx },
      ];
    }
  }

  const dates = parseDateRange(from, to);
  if (dates.error) {
    return res.status(400).json({ success: false, message: dates.error });
  }
  if (dates.from || dates.to) {
    filter.createdAt = {};
    if (dates.from) filter.createdAt.$gte = dates.from;
    if (dates.to) filter.createdAt.$lte = dates.to;
  }

  try {
    const orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .populate("items.product");
    return res.json({ success: true, count: orders.length, data: orders });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch orders" });
  }
});

// GET /api/orders/mine - orders belonging to the authenticated user only
router.get("/mine", authRequired, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user.sub })
      .sort({ createdAt: -1 })
      .populate("items.product");
    return res.json({
      success: true,
      count: orders.length,
      data: orders.map(customerOrderView),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch orders" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/:orderNumber/cancel
// ---------------------------------------------------------------------------
router.post("/:orderNumber/cancel", authRequired, async (req, res) => {
  const { orderNumber } = req.params;
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  try {
    const order = await Order.findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const access = await authorizeOrderAccess(req, order, { forCancellation: true });
    if (respondAccessError(res, access)) {
      return;
    }
    const allowedFrom = access.isAdmin ? ADMIN_CANCELLABLE : USER_CANCELLABLE;
    if (order.status === "cancelled") {
      return res.status(409).json({ success: false, message: "Order is already cancelled" });
    }
    if (!allowedFrom.includes(order.status)) {
      return res.status(409).json({
        success: false,
        message: `Orders in status '${order.status}' cannot be cancelled`,
      });
    }
    const cancelled = await cancelOrderWithStockRestore(order, allowedFrom, req.user.sub);
    const populated = await populatedOrder(cancelled);
    res.json({ success: true, data: customerOrderView(populated) });
    sendStatusChanged(cancelled, order.status);
    return;
  } catch (err) {
    if (err.code === "CANCEL_CONFLICT") {
      const current = await Order.findOne({ orderNumber }).select("status");
      const message =
        current && current.status === "cancelled"
          ? "Order is already cancelled"
          : err.message;
      return res.status(409).json({ success: false, message });
    }
    return res.status(500).json({ success: false, message: "Failed to cancel order" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/:orderNumber/notes - internal admin notes
// ---------------------------------------------------------------------------
router.post("/:orderNumber/notes", requireAdmin, async (req, res) => {
  const { orderNumber } = req.params;
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  const { note } = req.body || {};
  if (typeof note !== "string" || !note.trim() || note.trim().length > 2000) {
    return res.status(400).json({
      success: false,
      message: "note must be a non-empty string of at most 2000 characters",
    });
  }
  try {
    const updated = await Order.findOneAndUpdate(
      { orderNumber },
      {
        $push: {
          adminNotes: { text: note.trim(), by: req.user.sub, at: new Date() },
        },
      },
      { new: true }
    ).populate("items.product");
    if (!updated) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    return res.json({ success: true, data: updated });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to add note" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/:orderNumber/payment - provider webhook verification
// ---------------------------------------------------------------------------
function verifyPaymentSignature(orderNumber, status, transactionId, signature) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) return { error: "Payment verification is not configured", status: 503 };
  if (typeof signature !== "string" || !signature) {
    return { error: "Missing payment signature", status: 401 };
  }
  const payload = `${orderNumber}.${status}.${transactionId || ""}`;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  const given = signature.trim().toLowerCase();
  let valid = false;
  try {
    valid =
      expected.length === given.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
  } catch (_) {
    valid = false;
  }
  if (!valid) {
    return { error: "Invalid payment signature", status: 401 };
  }
  return { ok: true };
}

router.post("/:orderNumber/payment", async (req, res) => {
  const { orderNumber } = req.params;
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  const { status, transactionId, signature } = req.body || {};
  if (status !== "success" && status !== "failed") {
    return res.status(400).json({
      success: false,
      message: "status must be 'success' or 'failed'",
    });
  }
  if (typeof transactionId !== "string" || !transactionId.trim()) {
    return res.status(400).json({ success: false, message: "transactionId is required" });
  }
  const verified = verifyPaymentSignature(orderNumber, status, transactionId, signature);
  if (verified.error) {
    return res.status(verified.status).json({ success: false, message: verified.error });
  }

  try {
    const order = await Order.findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (order.paymentMethod !== "online") {
      return res.status(400).json({
        success: false,
        message: "This order does not use online payment",
      });
    }

    if (status === "success") {
      if (order.paymentStatus === "paid") {
        return res.json({ success: true, data: order, replayed: true });
      }
      // Failure is terminal for stock: the reserved units were already
      // returned. A verified success after that must not silently confirm an
      // order without stock.
      if (order.status === "payment_failed") {
        return res.status(409).json({
          success: false,
          message: "Order payment previously failed; place a new order",
        });
      }
      const nextStatus = order.status === "placed" ? "confirmed" : order.status;
      const historyEntry = {
        status: nextStatus,
        by: null,
        note: "Online payment verified",
      };
      const set = {
        paymentStatus: "paid",
        paymentReference: transactionId.trim(),
        paidAt: new Date(),
      };
      if (nextStatus !== order.status) set.status = nextStatus;
      const update = { $set: set };
      if (nextStatus !== order.status) {
        update.$push = { statusHistory: historyEntry };
      }
      const updated = await Order.findOneAndUpdate(
        {
          _id: order._id,
          paymentStatus: { $in: ["pending", "failed"] },
        },
        update,
        { new: true }
      ).populate("items.product");
      if (!updated) {
        const current = await Order.findById(order._id).populate("items.product");
        return res.json({ success: true, data: current, replayed: true });
      }
      if (nextStatus !== order.status) {
        sendStatusChanged(updated, order.status);
      }
      return res.json({ success: true, data: updated });
    }

    // status === "failed"
    if (order.paymentStatus === "failed" || order.status === "payment_failed") {
      return res.json({ success: true, data: order, replayed: true });
    }
    if (!["placed", "confirmed", "processing"].includes(order.status)) {
      return res.status(409).json({
        success: false,
        message: `Order in status '${order.status}' cannot be marked payment failed`,
      });
    }
    const failed = await terminalStatusWithStockRestore({
      order,
      allowedFrom: ["placed", "confirmed", "processing"],
      targetStatus: "payment_failed",
      paymentStatus: "failed",
      actorUserId: null,
      note: "Online payment failed",
    });
    const populated = await populatedOrder(failed);
    res.json({ success: true, data: populated });
    sendStatusChanged(failed, order.status);
    return;
  } catch (err) {
    if (err.code === "CANCEL_CONFLICT") {
      return res.status(409).json({ success: false, message: err.message });
    }
    return res.status(500).json({ success: false, message: "Failed to update payment" });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/orders/:orderNumber/status - admin-only status transition
// ---------------------------------------------------------------------------
router.put("/:orderNumber/status", requireAdmin, async (req, res) => {
  const { orderNumber } = req.params;
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  const { status, note } = req.body || {};
  if (!ORDER_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: "Invalid status" });
  }
  if (note !== undefined && (typeof note !== "string" || note.length > 500)) {
    return res.status(400).json({ success: false, message: "Invalid note" });
  }
  try {
    const order = await Order.findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (order.status === status) {
      return res.status(409).json({ success: false, message: `Order is already '${status}'` });
    }
    const allowed = STATUS_TRANSITIONS[order.status] || [];
    if (!allowed.includes(status)) {
      return res.status(409).json({
        success: false,
        message: `Invalid transition '${order.status}' → '${status}'`,
      });
    }
    // Online orders must never enter fulfilment before a signature-verified
    // payment success. This blocks an admin (or a compromised UI) from doing
    // so; only the payment webhook can move paymentStatus to paid.
    if (
      order.paymentMethod === "online" &&
      ONLINE_FULFILMENT_STATUSES.has(status) &&
      order.paymentStatus !== "paid"
    ) {
      return res.status(409).json({
        success: false,
        message: "Online payment is not verified yet",
      });
    }

    let updated = null;
    if (status === "cancelled") {
      updated = await cancelOrderWithStockRestore(order, [order.status], req.user.sub);
    } else if (status === "payment_failed") {
      updated = await terminalStatusWithStockRestore({
        order,
        allowedFrom: [order.status],
        targetStatus: "payment_failed",
        paymentStatus: "failed",
        actorUserId: req.user.sub,
        note: typeof note === "string" && note.trim() ? note.trim() : undefined,
      });
    } else {
      const set = { status };
      const history = {
        status,
        by: req.user.sub,
      };
      if (typeof note === "string" && note.trim()) history.note = note.trim();
      if (status === "refunded") set.paymentStatus = "refunded";
      if (
        status === "delivered" &&
        order.paymentMethod === "cod" &&
        order.paymentStatus === "pending"
      ) {
        set.paymentStatus = "paid";
        set.paidAt = new Date();
      }
      updated = await Order.findOneAndUpdate(
        { _id: order._id, status: order.status },
        { $set: set, $push: { statusHistory: history } },
        { new: true }
      ).populate("items.product");
      if (!updated) {
        return res.status(409).json({
          success: false,
          message: "Order status changed concurrently, please retry",
        });
      }
    }
    const populated = await populatedOrder(updated);
    res.json({ success: true, data: populated });
    sendStatusChanged(updated, order.status);
    return;
  } catch (err) {
    if (err.code === "CANCEL_CONFLICT") {
      const current = await Order.findOne({ orderNumber }).select("status");
      const message =
        current && current.status === "cancelled"
          ? "Order is already cancelled"
          : err.message;
      return res.status(409).json({ success: false, message });
    }
    return res.status(500).json({ success: false, message: "Failed to update order status" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/orders/:orderNumber - order details
// ---------------------------------------------------------------------------
router.get("/:orderNumber", optionalAuth, async (req, res) => {
  const { orderNumber } = req.params;
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  try {
    const order = await Order.findOne({ orderNumber }).populate("items.product");
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const isOwner = !!(
      order.user &&
      req.user &&
      String(req.user.sub) === String(order.user)
    );
    let isAdmin = false;
    if (!isOwner) {
      const admin = await resolveAdmin(req);
      if (!admin) {
        return res.status(req.user ? 403 : 401).json({
          success: false,
          message: req.user
            ? "Not authorized to access this order"
            : "Authorization token required",
        });
      }
      isAdmin = true;
    }
    const data = isAdmin ? order : customerOrderView(order);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch order" });
  }
});

// Returns the error side of authorizeOrderAccess as an HTTP response.
function respondAccessError(res, result) {
  if (!result.ok) {
    const status =
      (result.error && result.error.status) || result.status || 403;
    const message =
      typeof result.error === "string" ? result.error : "Not authorized";
    res.status(status).json({ success: false, message });
    return true;
  }
  return false;
}

module.exports = router;
