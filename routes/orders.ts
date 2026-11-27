import { Router } from "express";
import type { Request, Response } from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import type { ClientSession } from "mongoose";
import Product = require("../models/Product");
import StockMovement = require("../models/StockMovement");
import OrderModule = require("../models/Order");
import User = require("../models/User");
import Address = require("../models/Address");
import Cart = require("../models/Cart");
import Coupon = require("../models/Coupon");
import CouponRedemption = require("../models/CouponRedemption");
import FirstOrderClaim = require("../models/FirstOrderClaim");
import { getNextOrderNumber } from "../utils/orderNumber";
import { signOrderLookup, verifyOrderLookup, ORDER_LOOKUP_TOKEN_RE } from "../utils/orderLookupToken";
import {
  round2,
  getCheckoutSettings,
  validateCouponState,
  validateCouponForOrder,
  computePricing,
} from "../utils/pricing";
import { authRequired, optionalAuth, requireAdmin } from "../middleware/auth";
import { notifyOrderCreated, notifyOrderStatusChanged, notifyCancelledByCustomerAdmin, notifyRefundedAdmin } from "../utils/orderNotifications";
import { enabledProviders, defaultProvider, toMinor } from "../services/payments/config";
import { parseQueryInt } from "../utils/pagination";
import { orderPreviewLimiter, orderLookupLimiter } from "../middleware/rateLimit";
import {
  validateShippingAddress,
  addressToShippingAddress,
} from "../utils/addressValidation";

const Order = OrderModule;
const { ORDER_STATUSES, PAYMENT_METHODS, PAYMENT_STATUSES } = OrderModule;

type CodedError = Error & { code?: string | number };

function codedError(message: string, code: string | number): CodedError {
  const err = new Error(message) as CodedError;
  err.code = code;
  return err;
}

// Lazily ensure the per-user coupon claim collections exist (and their
// indexes) before the first transactional use. Mongo cannot create a
// collection inside a multi-document transaction on older servers.
let claimCollectionsReady: Promise<void> | null = null;
function ensureClaimCollections(): Promise<void> {
  if (!claimCollectionsReady) {
    claimCollectionsReady = (async () => {
      await CouponRedemption.createCollection().catch(() => {});
      await FirstOrderClaim.createCollection().catch(() => {});
      await CouponRedemption.init().catch(() => {});
      await FirstOrderClaim.init().catch(() => {});
    })();
  }
  return claimCollectionsReady;
}

// StockMovement rows are written inside order transactions. Pre-create the
// collection (and its indexes) so the first order on an older MongoDB server
// never tries to create a collection mid-transaction.
let stockMovementsReady: Promise<void> | null = null;
function ensureStockMovementsCollection(): Promise<void> {
  if (!stockMovementsReady) {
    stockMovementsReady = (async () => {
      await StockMovement.createCollection().catch(() => {});
      await StockMovement.init().catch(() => {});
    })();
  }
  return stockMovementsReady;
}

function isTransactionNotSupportedError(err: unknown): boolean {
  const e = err as { message?: unknown; code?: unknown } | null;
  const msg = e && typeof e.message === "string" ? e.message : "";
  return (
    msg.includes("Transaction numbers are only allowed on a replica set") ||
    msg.includes("replica set") ||
    e?.code === 20
  );
}

// ---------------------------------------------------------------------------
// Request validation helpers
// ---------------------------------------------------------------------------
function isValidEmail(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim())
  );
}

function normalizeEmail(value: unknown): string {
  return String(value).toLowerCase().trim();
}

type NormalizeSizeResult = { size?: string; error?: string };

function normalizeSize(value: unknown): NormalizeSizeResult {
  if (value === undefined || value === null || value === "") return { size: "" };
  if (typeof value !== "string") return { error: "size must be a string" };
  const size = value.trim();
  if (size.length > 40) return { error: "size must be at most 40 characters" };
  return { size };
}

function extractIdempotencyKey(
  req: Request
): { key: string | null } | { error: string } {
  const header = typeof req.get === "function" ? req.get("Idempotency-Key") : undefined;
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const bodyKey = body ? body.idempotencyKey : undefined;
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

function extractPaymentMethod(
  req: Request
): { method: string } | { error: string } {
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const raw = body ? body.paymentMethod : undefined;
  if (raw === undefined || raw === null || raw === "") {
    return { method: "cod" };
  }
  if (typeof raw !== "string" || !(PAYMENT_METHODS as readonly string[]).includes(raw)) {
    return { error: "paymentMethod must be 'cod' or 'online'" };
  }
  return { method: raw };
}

function extractShippingAddressId(
  body: Record<string, unknown>
): { id: string | null } | { error: string } {
  const raw = body ? body.shippingAddressId : undefined;
  if (raw === undefined || raw === null || raw === "") {
    return { id: null };
  }
  if (typeof raw !== "string" || !mongoose.Types.ObjectId.isValid(raw)) {
    return { error: "Invalid shippingAddressId" };
  }
  return { id: raw };
}

// Resolves the address used for an order. A saved address is loaded from the
// database and copied into the order snapshot, so the client cannot tamper
// with it and later edits to the address book never rewrite order history.
async function resolveOrderAddress({
  userId,
  addressId,
  bodyAddress,
}: {
  userId: unknown;
  addressId: string | null;
  bodyAddress: unknown;
}): Promise<
  | { address: Record<string, string>; addressId?: unknown }
  | { address: null }
  | { error: string; status: number }
> {
  if (addressId) {
    if (!userId) {
      return { error: "Sign in to use a saved address", status: 401 };
    }
    const saved = await Address.findOne({ _id: addressId, user: userId });
    if (!saved) {
      return { error: "Saved address not found", status: 404 };
    }
    return {
      address: addressToShippingAddress(saved),
      addressId: (saved as { _id: unknown })._id,
    };
  }
  if (bodyAddress !== undefined) {
    const validated = validateShippingAddress(bodyAddress);
    if ("error" in validated) {
      return { error: validated.error, status: 400 };
    }
    return { address: validated.values };
  }
  return { address: null };
}

// Imports a coupon only from its code string. Every other coupon property
// comes from the database; clients cannot influence type, value or limits.
function extractCouponCode(
  req: Request
): { code: string | null } | { error: string } {
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const couponCode = body ? body.couponCode : undefined;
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

type NormalizedItem = { productId: unknown; qty: number; size: string };

function normalizeItems(
  items: unknown
): { items: NormalizedItem[] } | { error: string } {
  if (!Array.isArray(items) || items.length === 0) {
    return { error: "items array is required" };
  }
  const normalized: NormalizedItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (
      !it ||
      typeof it !== "object" ||
      Array.isArray(it)
    ) {
      return { error: "Each item requires productId and a positive integer qty" };
    }
    const obj = it as Record<string, unknown>;
    if (
      !obj.productId ||
      !Number.isInteger(obj.qty) ||
      (obj.qty as number) <= 0
    ) {
      return {
        error: "Each item requires productId and a positive integer qty",
      };
    }
    if (!mongoose.Types.ObjectId.isValid(obj.productId as string)) {
      return { error: "Invalid productId" };
    }
    const sizeResult = normalizeSize(obj.size);
    if (sizeResult.error) return { error: sizeResult.error };
    const size = sizeResult.size ?? "";
    // A product may appear once per size/variant. Reject only exact duplicate
    // product+size lines so a cart with multiple sizes remains valid.
    const dedupeKey = `${obj.productId}:${size}`;
    if (seen.has(dedupeKey)) {
      return { error: "Duplicate product and size in items" };
    }
    seen.add(dedupeKey);
    normalized.push({
      productId: obj.productId,
      qty: obj.qty as number,
      size,
    });
  }
  return { items: normalized };
}

// Loads the coupon document by code (null when no code supplied) and validates
// its state and order-dependent rules against the server-computed subtotal.
async function resolveCoupon(
  code: string | null,
  subtotal: number,
  orderUserId: unknown
): Promise<{ coupon: unknown } | { error: string; code?: string }> {
  if (!code) {
    return { coupon: null };
  }
  const couponDoc = await Coupon.findOne({ code });
  const state = validateCouponState(couponDoc as unknown as Parameters<typeof validateCouponState>[0]);
  if (state && typeof state === "object" && "error" in state && state.error) {
    return state as { error: string; code?: string };
  }
  return validateCouponForOrder(
    couponDoc as unknown as Parameters<typeof validateCouponForOrder>[0],
    subtotal,
    orderUserId as Parameters<typeof validateCouponForOrder>[2]
  );
}

async function estimateSubtotal(
  normalized: NormalizedItem[]
): Promise<{ missing: boolean; subtotal?: number }> {
  const productDocs = await Product.find({
    _id: mongoose.trusted({ $in: normalized.map((n) => n.productId) }),
  }).select("_id price");
  const byId = new Map(productDocs.map((p: unknown) => [String((p as { _id: unknown })._id), p]));
  let subtotal = 0;
  for (const { productId, qty } of normalized) {
    const doc = byId.get(String(productId));
    if (!doc) {
      return { missing: true };
    }
    subtotal += (doc as { price: number }).price * qty;
  }
  return { missing: false, subtotal: round2(subtotal) };
}

// Resolves the customer contact snapshot. Signed-in customers always use the
// registered account email; guests use the email supplied at checkout.
async function resolveCustomer({
  orderUserId,
  address,
  bodyEmail,
}: {
  orderUserId: unknown;
  address: Record<string, string> | null;
  bodyEmail: unknown;
}): Promise<
  | { customerName: string; customerEmail: string; customerPhone: string }
  | { error: string; status: number }
> {
  if (orderUserId) {
    const user = await User.findById(orderUserId).select("name email");
    if (!user) {
      return { error: "User account not found", status: 401 };
    }
    const u = user as { name?: string; email?: string };
    return {
      customerName: (u.name || (address ? address.fullName : "")) as string,
      customerEmail: (u.email as string) || "",
      customerPhone: (address && address.phone ? address.phone : "") as string,
    };
  }

  const raw = bodyEmail === undefined ? "" : bodyEmail;
  if (raw !== "" && raw !== null && !isValidEmail(raw)) {
    return { error: "A valid customerEmail is required", status: 400 };
  }
  return {
    customerName: (address ? (address.fullName as string) : "") as string,
    customerEmail: raw ? normalizeEmail(raw) : "",
    customerPhone: (address && address.phone ? address.phone : "") as string,
  };
}

// ---------------------------------------------------------------------------
// Order creation with atomic stock deduction
// ---------------------------------------------------------------------------

type StockChange = {
  productId: unknown;
  previousStock: number;
  newStock: number;
  qty: number;
};

function stockNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function orderMovement(change: StockChange, orderNumber: string, actorUserId: unknown) {
  return {
    product: change.productId,
    type: "order" as const,
    mode: null,
    quantity: change.qty,
    delta: change.newStock - change.previousStock,
    previousStock: change.previousStock,
    newStock: change.newStock,
    reason: `Order ${orderNumber}`,
    note: "",
    reference: orderNumber,
    by: actorUserId || null,
  };
}

function cancellationMovement(
  change: StockChange,
  orderNumber: string,
  targetStatus: string,
  actorUserId: unknown
) {
  const label = targetStatus === "payment_failed" ? "payment failed" : targetStatus;
  return {
    product: change.productId,
    type: "cancellation" as const,
    mode: null,
    quantity: change.qty,
    delta: change.newStock - change.previousStock,
    previousStock: change.previousStock,
    newStock: change.newStock,
    reason: `Order ${orderNumber} ${label}`,
    note: "",
    reference: orderNumber,
    by: actorUserId || null,
  };
}

async function createOrderWithStock(
  normalized: NormalizedItem[],
  orderUserId: unknown,
  extraOrderFields: Record<string, unknown> | undefined,
  pricingCtx: { couponDoc?: unknown; settings?: unknown } | undefined
): Promise<unknown> {
  const couponDoc = pricingCtx && pricingCtx.couponDoc ? pricingCtx.couponDoc : null;
  const settings =
    pricingCtx && pricingCtx.settings
      ? pricingCtx.settings
      : {
          shipping: { flatRate: 0, freeShippingThreshold: null },
          tax: { ratePercent: 0 },
        };

  await ensureClaimCollections();
  await ensureStockMovementsCollection();

  const consumeCouponOnce = async (session: ClientSession | null) => {
    if (!couponDoc) {
      return false;
    }
    const cd = couponDoc as { _id: unknown; usageLimit: number | null; isActive: boolean };
    const cond =
      cd.usageLimit !== null
        ? { _id: cd._id, isActive: true, usedCount: mongoose.trusted({ $lt: cd.usageLimit }) }
        : { _id: cd._id, isActive: true };
    const bumped = await Coupon.findOneAndUpdate(cond, { $inc: { usedCount: 1 } }, {
      new: true,
      session: session ?? undefined,
    });
    if (!bumped) {
      const err = codedError("This coupon has reached its total usage limit", "COUPON_USAGE_LIMIT");
      throw err;
    }
    return true;
  };

  const releaseCouponOnce = async () => {
    if (!couponDoc) {
      return;
    }
    const cd = couponDoc as { _id: unknown };
    try {
      await Coupon.updateOne({ _id: cd._id }, { $inc: { usedCount: -1 } });
    } catch {
      void 0;
    }
  };

  const claimPerUserCoupon = async (session: ClientSession | null) => {
    if (!couponDoc || !orderUserId) {
      return;
    }
    const cd = couponDoc as {
      _id: unknown;
      perUserLimit: number | null;
      firstOrderOnly: boolean;
    };

    let incrementedPerUser = false;
    if (cd.perUserLimit !== null) {
      if (cd.perUserLimit === 0) {
        throw codedError("This coupon has reached its per-user usage limit", "COUPON_PER_USER_LIMIT");
      }
      try {
        await CouponRedemption.findOneAndUpdate(
          { coupon: cd._id as mongoose.Types.ObjectId, user: orderUserId as mongoose.Types.ObjectId, count: mongoose.trusted({ $lt: cd.perUserLimit }) },
          { $inc: { count: 1 } },
          { upsert: true, new: true, session: session ?? undefined }
        );
        incrementedPerUser = true;
      } catch (err) {
        const e = err as { code?: number };
        if (e?.code === 11000) {
          throw codedError("This coupon has reached its per-user usage limit", "COUPON_PER_USER_LIMIT");
        }
        throw err;
      }
    }
    if (cd.firstOrderOnly) {
      try {
        await FirstOrderClaim.create([{ user: orderUserId as mongoose.Types.ObjectId }], {
          session: session ?? undefined,
        });
      } catch (err) {
        // Only undo by hand outside a transaction: inside one, the abort
        // already rolls the increment back (a manual undo would double-count).
        if (incrementedPerUser && !session) {
          try {
            await CouponRedemption.updateOne(
              { coupon: cd._id as mongoose.Types.ObjectId, user: orderUserId as mongoose.Types.ObjectId },
              { $inc: { count: -1 } }
            );
          } catch {
            void 0;
          }
        }
        const e = err as { code?: number };
        if (e?.code === 11000) {
          throw codedError("This coupon is valid on your first order only", "COUPON_FIRST_ORDER_ONLY");
        }
        throw err;
      }
    }
  };

  const computeOrderMoney = (orderItemsArr: Array<Record<string, unknown>>) => {
    const subtotal = orderItemsArr.reduce(
      (sum, it) => sum + (it.priceAtPurchase as number) * (it.qty as number),
      0
    );
    const pricing = computePricing({ subtotal, couponDoc: couponDoc as never, settings: settings as never });
    const cd = couponDoc as { minOrderAmount: number } | null;
    if (couponDoc && pricing.subtotal < cd!.minOrderAmount) {
      const err = codedError(
        `This coupon requires a minimum order of ${cd!.minOrderAmount}`,
        "COUPON_MIN_ORDER_NOT_MET"
      );
      throw err;
    }
    return pricing;
  };

  const buildOrderDoc = (
    orderNumber: string,
    orderItemsArr: Array<Record<string, unknown>>,
    pricing: Record<string, unknown>
  ): Record<string, unknown> => {
    const orderDoc: Record<string, unknown> = {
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
    if (extraOrderFields && extraOrderFields.paymentMethod === "online" && extraOrderFields.paymentProvider) {
      orderDoc.amountMinor = toMinor(pricing.total as number);
      orderDoc.currency = "INR";
    } else {
      orderDoc.paymentProvider = null;
    }
    return orderDoc;
  };

  let session: ClientSession | null = null;
  try {
    session = await mongoose.startSession();
  } catch {
    session = null;
  }

  const attemptTransaction = async () => {
    let createdOrder: unknown = null;
    await (session as ClientSession).withTransaction(async () => {
      const orderItems: Array<Record<string, unknown>> = [];
      const stockChanges: StockChange[] = [];

      for (const { productId, qty, size } of normalized) {
        const updated = await Product.findOneAndUpdate(
          { _id: productId, isActive: true, stock: mongoose.trusted({ $gte: qty }) },
          { $inc: { stock: -qty } },
          { new: true, session }
        );
        const u = updated as { _id: unknown; price: number; stock?: unknown } | null;
        if (!u) {
          const exists = await Product.findById(productId).session(session);
          const ex = exists as { isActive?: boolean } | null;
          if (!exists || !ex?.isActive) {
            const err = codedError(`Product not found: ${productId}`, "PRODUCT_NOT_FOUND");
            throw err;
          }
          const err = codedError(`Insufficient stock for product: ${productId}`, "INSUFFICIENT_STOCK");
          throw err;
        }
        const newStock = stockNumber(u.stock);
        stockChanges.push({
          productId: u._id,
          previousStock: newStock + qty,
          newStock,
          qty,
        });
        orderItems.push({
          product: u._id,
          qty,
          priceAtPurchase: u.price,
          size: size || "",
        });
      }

      await consumeCouponOnce(session);

      if (couponDoc && orderUserId) {
        await claimPerUserCoupon(session);
      }

      const pricing = computeOrderMoney(orderItems);
      const orderNumber = await getNextOrderNumber(session);
      const orderDoc = buildOrderDoc(orderNumber, orderItems, pricing as unknown as Record<string, unknown>);
      const orders = await Order.create([orderDoc], { session });
      createdOrder = Array.isArray(orders) ? orders[0] : orders;
      if (stockChanges.length > 0) {
        await StockMovement.insertMany(
          stockChanges.map((change) => orderMovement(change, orderNumber, orderUserId)),
          { session }
        );
      }
    });
    return createdOrder;
  };

  const attemptCompensating = async () => {
    const decremented: Array<{ productId: unknown; qty: number }> = [];
    const orderItems: Array<Record<string, unknown>> = [];
    const stockChanges: StockChange[] = [];
    let couponConsumed = false;
    let userCouponClaimed = false;
    try {
      for (const { productId, qty, size } of normalized) {
        const updated = await Product.findOneAndUpdate(
          { _id: productId, isActive: true, stock: mongoose.trusted({ $gte: qty }) },
          { $inc: { stock: -qty } },
          { new: true }
        );
        const u = updated as { _id: unknown; price: number; stock?: unknown } | null;
        if (!u) {
          const exists = await Product.findById(productId);
          const ex = exists as { isActive?: boolean } | null;
          if (!exists || !ex?.isActive) {
            const err = codedError(`Product not found: ${productId}`, "PRODUCT_NOT_FOUND");
            throw err;
          }
          const err = codedError(`Insufficient stock for product: ${productId}`, "INSUFFICIENT_STOCK");
          throw err;
        }
        const newStock = stockNumber(u.stock);
        stockChanges.push({
          productId: u._id,
          previousStock: newStock + qty,
          newStock,
          qty,
        });
        decremented.push({ productId, qty });
        orderItems.push({
          product: u._id,
          qty,
          priceAtPurchase: u.price,
          size: size || "",
        });
      }

      couponConsumed = await consumeCouponOnce(null);
      if (couponDoc && orderUserId) {
        await claimPerUserCoupon(null);
        userCouponClaimed = true;
      }
      const pricing = computeOrderMoney(orderItems);
      const orderNumber = await getNextOrderNumber(null);
      const orderDoc = buildOrderDoc(orderNumber, orderItems, pricing as unknown as Record<string, unknown>);
      const created = await Order.create(orderDoc);
      if (stockChanges.length > 0) {
        try {
          await StockMovement.insertMany(
            stockChanges.map((change) => orderMovement(change, orderNumber, orderUserId))
          );
        } catch {
          // The order is already saved; a missing audit row must not roll it
          // back. The fallback path only runs on servers without transactions.
          void 0;
        }
      }
      return created;
    } catch (err) {
      for (const d of decremented) {
        try {
          await Product.findByIdAndUpdate(d.productId, { $inc: { stock: d.qty } });
        } catch {
          void 0;
        }
      }
      if (couponConsumed) {
        await releaseCouponOnce();
      }
      if (userCouponClaimed && couponDoc && orderUserId) {
        const cd = couponDoc as { _id: unknown; perUserLimit: number | null; firstOrderOnly: boolean };
        if (cd.perUserLimit !== null) {
          try {
            await CouponRedemption.updateOne(
              { coupon: cd._id as mongoose.Types.ObjectId, user: orderUserId as mongoose.Types.ObjectId },
              { $inc: { count: -1 } }
            );
          } catch {
            void 0;
          }
        }
        if (cd.firstOrderOnly) {
          try {
            await FirstOrderClaim.deleteOne({ user: orderUserId as mongoose.Types.ObjectId });
          } catch {
            void 0;
          }
        }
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
          await (session as ClientSession).endSession();
        } catch { void 0; }
      }
    }
    return await attemptCompensating();
  } catch (err) {
    try {
      if (session) await (session as ClientSession).endSession();
    } catch { void 0; }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------
function respondOrderError(res: Response, err: unknown): boolean {
  const e = err as CodedError;
  if (e?.code === "INSUFFICIENT_STOCK") {
    res.status(409).json({ success: false, message: e.message });
    return true;
  }
  if (e?.code === "PRODUCT_NOT_FOUND") {
    res.status(404).json({ success: false, message: e.message });
    return true;
  }
  if (e?.code === "ORDER_CAPACITY_EXHAUSTED") {
    res.status(409).json({ success: false, message: e.message });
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
  if (couponConflictCodes.has(String(e?.code))) {
    res.status(409).json({ success: false, message: e.message });
    return true;
  }
  if (couponValidationCodes.has(String(e?.code))) {
    res.status(400).json({ success: false, message: e.message });
    return true;
  }
  const name = (err as { name?: unknown })?.name;
  if (name === "ValidationError") {
    res.status(400).json({ success: false, message: "Invalid request data" });
    return true;
  }
  if (e?.code === 11000) {
    res.status(409).json({ success: false, message: "Order number conflict, please retry" });
    return true;
  }
  res.status(500).json({ success: false, message: "Failed to create order" });
  return true;
}

function respondCouponError(
  res: Response,
  couponFailure: unknown
): boolean {
  const cf = couponFailure as { error?: string; code?: string } | null;
  if (!cf || !cf.error) {
    return false;
  }
  const status = cf.code === "COUPON_USAGE_LIMIT" ? 409 : 400;
  res.status(status).json({ success: false, message: cf.error });
  return true;
}

async function populatedOrder(order: unknown): Promise<unknown> {
  if (!order) return order;
  try {
    const o = order as { populate: (p: string) => Promise<unknown> };
    return await o.populate("items.product");
  } catch {
    return order;
  }
}

// Customer-facing responses must never include internal admin notes or the
// raw idempotency key.
function customerOrderView(order: unknown): unknown {
  const plain =
    order && typeof order === "object" && "toObject" in order && typeof (order as { toObject?: unknown }).toObject === "function"
      ? (order as { toObject: () => unknown }).toObject()
      : order;
  if (!plain || typeof plain !== "object") return plain;
  const p = plain as Record<string, unknown>;
  delete p.adminNotes;
  delete p.idempotencyKey;
  delete p.idempotencyOwner;
  delete p.processedEvents;
  return p;
}

function sendCreated(order: unknown): void {
  Promise.resolve()
    .then(() => notifyOrderCreated(order as never))
    .catch((err) => {
      console.error("[orders] order notification failed:", err && (err as { message?: string }).message);
    });
}

function sendStatusChanged(order: unknown, previousStatus: unknown): void {
  Promise.resolve()
    .then(() => notifyOrderStatusChanged(order as never, previousStatus as never))
    .catch((err) => {
      console.error("[orders] status notification failed:", err && (err as { message?: string }).message);
    });
}

function notifyCancelledByCustomerAdminWrap(order: unknown): void {
  Promise.resolve()
    .then(() => notifyCancelledByCustomerAdmin(order as never))
    .catch((err) => {
      console.error("[orders] cancelled by customer admin notification failed:", err && (err as { message?: string }).message);
    });
}

function notifyRefundedAdminWrap(order: unknown): void {
  Promise.resolve()
    .then(() => notifyRefundedAdmin(order as never))
    .catch((err) => {
      console.error("[orders] refunded admin notification failed:", err && (err as { message?: string }).message);
    });
}

function idempotencyOwner(orderUserId: unknown, customerEmail: string): string | null {
  if (orderUserId) {
    return "user:" + String(orderUserId);
  }
  const email = typeof customerEmail === "string" ? customerEmail.trim() : "";
  if (!email) return null;
  const normalized = normalizeEmail(email);
  return "guest:" + crypto.createHash("sha256").update(normalized).digest("hex");
}

async function findReplay(idempotencyKey: string | null): Promise<unknown> {
  if (!idempotencyKey) return null;
  return Order.findOne({ idempotencyKey }).select("+idempotencyOwner").populate("items.product");
}

function replayAllowed(existing: unknown, owner: string | null): boolean {
  if (owner === null) return false;
  const ex = existing as { idempotencyOwner?: unknown; user?: unknown } | null;
  if (!ex) return false;
  const existingOwner = ex.idempotencyOwner;
  if (existingOwner !== null && existingOwner !== undefined) {
    return existingOwner === owner;
  }
  // Legacy orders without idempotencyOwner.
  if (ex.user) {
    return owner === "user:" + String(ex.user);
  }
  return false;
}

async function replayResponse(res: Response, existing: unknown): Promise<Response> {
  return res.status(200).json({
    success: true,
    data: customerOrderView(existing),
    replayed: true,
  });
}

// ---------------------------------------------------------------------------
// Order management: status transitions, cancellation and access control.
// ---------------------------------------------------------------------------
const STATUS_TRANSITIONS: Record<string, string[]> = {
  placed: ["confirmed", "processing", "shipped", "delivered", "cancelled", "payment_failed"],
  confirmed: ["processing", "shipped", "delivered", "cancelled"],
  processing: ["shipped", "delivered", "cancelled"],
  shipped: ["delivered", "cancelled"],
  delivered: ["refunded"],
  cancelled: [],
  payment_failed: ["cancelled"],
  refunded: [],
};
const ONLINE_FULFILMENT_STATUSES = new Set(["confirmed", "processing", "shipped", "delivered"]);

const USER_CANCELLABLE = ["placed", "confirmed", "processing"];
const ADMIN_CANCELLABLE = ["placed", "confirmed", "processing", "shipped", "payment_failed"];

async function resolveAdmin(req: Request): Promise<unknown> {
  if (!req.user || !req.user.sub) {
    return null;
  }
  const user = await User.findById(req.user.sub).select("+role +isEmailVerified");
  if (!user) return null;
  const u = user as { isEmailVerified?: boolean; role?: string };
  if (!u.isEmailVerified || u.role !== "admin") {
    return null;
  }
  return user;
}

async function restoreOrderStock(
  orderItems: unknown,
  session: ClientSession | null
): Promise<StockChange[]> {
  const options = session ? { session } : {};
  const items = Array.isArray(orderItems) ? orderItems : [];
  const changes: StockChange[] = [];
  for (const item of items) {
    const it = item as { product: unknown; qty: number };
    try {
      const before = await Product.findByIdAndUpdate(
        it.product,
        { $inc: { stock: it.qty } },
        { ...options, new: false }
      );
      if (!before) continue;
      const previousStock = stockNumber((before as { stock?: unknown }).stock);
      changes.push({
        productId: before._id,
        previousStock,
        newStock: previousStock + it.qty,
        qty: it.qty,
      });
    } catch (err) {
      if (session) {
        throw err;
      }
    }
  }
  return changes;
}

async function terminalStatusWithStockRestore(params: {
  order: unknown;
  allowedFrom: string[];
  targetStatus: string;
  paymentStatus?: string;
  actorUserId: unknown;
  note?: string;
}): Promise<unknown> {
  const { order, allowedFrom, targetStatus, paymentStatus, actorUserId, note } = params;
  const o = order as {
    _id: unknown;
    stockRestored?: boolean;
    items: unknown;
    orderNumber?: string;
  };

  await ensureStockMovementsCollection();

  let session: ClientSession | null = null;
  try {
    session = await mongoose.startSession();
  } catch {
    session = null;
  }

  const alreadyRestored = o.stockRestored === true;
  const filter: Record<string, unknown> = {
    _id: o._id,
    status: mongoose.trusted({ $in: allowedFrom }),
  };
  if (!alreadyRestored) {
    filter.stockRestored = mongoose.trusted({ $ne: true });
  }
  const set: Record<string, unknown> = { status: targetStatus, stockRestored: true };
  if (paymentStatus) set.paymentStatus = paymentStatus;
  const historyEntry: Record<string, unknown> = { status: targetStatus, by: actorUserId || null };
  if (note) historyEntry.note = note;
  const update: Record<string, unknown> = {
    $set: set,
    $push: { statusHistory: historyEntry },
  };

  const attemptTransaction = async () => {
    let updated: unknown = null;
    await (session as ClientSession).withTransaction(async () => {
      updated = await Order.findOneAndUpdate(filter, update, {
        new: true,
        session,
      });
      const u = updated as { _id?: unknown } | null;
      if (!u || alreadyRestored) {
        return;
      }
      const restored = await restoreOrderStock(o.items, session);
      if (restored.length > 0) {
        await StockMovement.insertMany(
          restored.map((change) =>
            cancellationMovement(
              change,
              o.orderNumber ?? "",
              targetStatus,
              actorUserId
            )
          ),
          { session }
        );
      }
    });
    if (!updated) {
      const err = codedError("Order can no longer be updated in its current state", "CANCEL_CONFLICT");
      throw err;
    }
    return updated;
  };

  const attemptFallback = async () => {
    const updated = await Order.findOneAndUpdate(filter, update, { new: true });
    if (!updated) {
      const err = codedError("Order can no longer be updated in its current state", "CANCEL_CONFLICT");
      throw err;
    }
    if (!alreadyRestored) {
      const restored = await restoreOrderStock(o.items, null);
      if (restored.length > 0) {
        try {
          await StockMovement.insertMany(
            restored.map((change) =>
              cancellationMovement(
                change,
                o.orderNumber ?? "",
                targetStatus,
                actorUserId
              )
            )
          );
        } catch {
          // Stock is already restored; the audit row is best-effort on
          // servers without transaction support.
          void 0;
        }
      }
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
          await (session as ClientSession).endSession();
        } catch { void 0; }
      }
    }
    return await attemptFallback();
  } catch (err) {
    try {
      if (session) await (session as ClientSession).endSession();
    } catch { void 0; }
    throw err;
  }
}

async function cancelOrderWithStockRestore(
  order: unknown,
  allowedFrom: string[],
  actorUserId: unknown
): Promise<unknown> {
  return terminalStatusWithStockRestore({
    order,
    allowedFrom,
    targetStatus: "cancelled",
    actorUserId,
  });
}

async function authorizeOrderAccess(
  req: Request,
  order: unknown,
  opts: { forCancellation?: boolean } = {}
): Promise<
  | { ok: true; isAdmin: boolean }
  | { error: string; status: number }
> {
  const forCancellation = opts.forCancellation === true;
  if (!order) {
    return { error: "Order not found", status: 404 };
  }
  const ord = order as { user?: unknown };
  const isOwner = !!(req.user && String(req.user.sub) === String(ord.user));
  if (isOwner) {
    return { ok: true, isAdmin: false };
  }
  const admin = await resolveAdmin(req);
  if (admin) {
    return { ok: true, isAdmin: true };
  }
  if (!req.user || !req.user.sub) {
    if (!ord.user) {
      return forCancellation
        ? { error: "Guest orders can only be cancelled by an administrator", status: 403 }
        : { ok: true, isAdmin: false };
    }
    return { error: "Authorization token required", status: 401 };
  }
  return { error: "Not authorized to access this order", status: 403 };
}

const router = Router();

// ---------------------------------------------------------------------------
// POST /api/orders - guest or authenticated direct checkout
// ---------------------------------------------------------------------------
router.post("/", optionalAuth, async (req: Request, res: Response) => {
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const normalizedResult = normalizeItems(body.items);
  if ("error" in normalizedResult) {
    return res.status(400).json({ success: false, message: normalizedResult.error });
  }
  const normalized = normalizedResult.items;

  const extracted = extractCouponCode(req);
  if ("error" in extracted) {
    return res.status(400).json({ success: false, message: extracted.error });
  }

  const idem = extractIdempotencyKey(req);
  if ("error" in idem) {
    return res.status(400).json({ success: false, message: idem.error });
  }

  const payment = extractPaymentMethod(req);
  if ("error" in payment) {
    return res.status(400).json({ success: false, message: payment.error });
  }

  let resolvedPaymentProvider: string | null = null;
  if (payment.method === "online") {
    const requested =
      typeof body.paymentProvider === "string" ? body.paymentProvider.trim() : undefined;
    resolvedPaymentProvider = requested || defaultProvider();
    if (!(enabledProviders() as string[]).includes(resolvedPaymentProvider)) {
      return res.status(400).json({ success: false, message: "This payment option is not available" });
    }
  }

  const addressIdResult = extractShippingAddressId(body);
  if ("error" in addressIdResult) {
    return res.status(400).json({ success: false, message: addressIdResult.error });
  }

  let orderUserId: unknown = null;
  if (req.user && req.user.sub) {
    const tokenUser = await User.findById(req.user.sub).select("_id");
    if (!tokenUser) {
      return res.status(401).json({ success: false, message: "User account not found" });
    }
    orderUserId = (tokenUser as { _id: unknown })._id;
  }

  const addressResult = await resolveOrderAddress({
    userId: orderUserId,
    addressId: addressIdResult.id,
    bodyAddress: body.shippingAddress,
  });
  if ("error" in addressResult) {
    return res
      .status(addressResult.status || 400)
      .json({ success: false, message: addressResult.error });
  }
  const address = addressResult.address;

  const customer = await resolveCustomer({
    orderUserId,
    address,
    bodyEmail: body.customerEmail,
  });
  if ("error" in customer) {
    return res
      .status(customer.status || 400)
      .json({ success: false, message: customer.error });
  }

  try {
    const replay = await findReplay(idem.key);
    if (replay) {
      const owner = idempotencyOwner(orderUserId, customer.customerEmail);
      if (!replayAllowed(replay, owner)) {
        return res.status(409).json({ success: false, message: "Idempotency key already used" });
      }
      const replayOrder = replay as { user?: unknown; customerEmail?: string; orderNumber?: string };
      const replayBody: Record<string, unknown> = {
        success: true,
        data: customerOrderView(replay),
        replayed: true,
      };
      if (!replayOrder.user && replayOrder.customerEmail) {
        const lt = signOrderLookup(String(replayOrder.orderNumber), replayOrder.customerEmail);
        if (lt !== null) replayBody.lookupToken = lt;
      }
      return res.status(200).json(replayBody);
    }

    const settings = await getCheckoutSettings();
    const estimate = await estimateSubtotal(normalized);
    let couponDoc: unknown = null;
    if (!estimate.missing) {
      const couponFailure = await resolveCoupon(extracted.code, estimate.subtotal as number, orderUserId);
      if (respondCouponError(res, couponFailure)) {
        return;
      }
      couponDoc = extracted.code ? await Coupon.findOne({ code: extracted.code }) : null;
    }

    const extraOrderFields: Record<string, unknown> = {
      customerName: customer.customerName,
      customerEmail: customer.customerEmail,
      customerPhone: customer.customerPhone,
      paymentMethod: payment.method,
      paymentStatus: "pending",
      paymentProvider: resolvedPaymentProvider,
    };
    if (address) extraOrderFields.shippingAddress = address;
    if ("addressId" in addressResult && addressResult.addressId) {
      extraOrderFields.shippingAddressId = addressResult.addressId;
    }
    if (idem.key) {
      extraOrderFields.idempotencyKey = idem.key;
      extraOrderFields.idempotencyOwner = idempotencyOwner(orderUserId, customer.customerEmail);
    }

    const order = await createOrderWithStock(normalized, orderUserId, extraOrderFields, {
      couponDoc,
      settings,
    });
    const populated = await populatedOrder(order);
    const createdOrder = populated as { user?: unknown; customerEmail?: string; orderNumber?: string };
    const createBody: Record<string, unknown> = {
      success: true,
      data: customerOrderView(populated),
    };
    if (!orderUserId && createdOrder.customerEmail) {
      const lt = signOrderLookup(String(createdOrder.orderNumber), createdOrder.customerEmail);
      if (lt !== null) createBody.lookupToken = lt;
    }
    res.status(201).json(createBody);
    sendCreated(order);
    return;
  } catch (err) {
    if (idem.key && err && (err as CodedError).code === 11000) {
      const existing = await findReplay(idem.key);
      if (existing) {
        const owner = idempotencyOwner(orderUserId, customer.customerEmail);
        if (!replayAllowed(existing, owner)) {
          return res.status(409).json({ success: false, message: "Idempotency key already used" });
        }
        const existingOrder = existing as { user?: unknown; customerEmail?: string; orderNumber?: string };
        const existingBody: Record<string, unknown> = {
          success: true,
          data: customerOrderView(existing),
          replayed: true,
        };
        if (!existingOrder.user && existingOrder.customerEmail) {
          const lt = signOrderLookup(String(existingOrder.orderNumber), existingOrder.customerEmail);
          if (lt !== null) existingBody.lookupToken = lt;
        }
        return res.status(200).json(existingBody);
      }
    }
    respondOrderError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/checkout - cart-based checkout for authenticated users
// ---------------------------------------------------------------------------
router.post("/checkout", authRequired, async (req: Request, res: Response) => {
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const addressIdResult = extractShippingAddressId(body);
  if ("error" in addressIdResult) {
    return res.status(400).json({ success: false, message: addressIdResult.error });
  }
  if (!addressIdResult.id && body.shippingAddress === undefined) {
    return res.status(400).json({
      success: false,
      message: "A shippingAddress or shippingAddressId is required",
    });
  }

  const extracted = extractCouponCode(req);
  if ("error" in extracted) {
    return res.status(400).json({ success: false, message: extracted.error });
  }

  const idem = extractIdempotencyKey(req);
  if ("error" in idem) {
    return res.status(400).json({ success: false, message: idem.error });
  }

  const payment = extractPaymentMethod(req);
  if ("error" in payment) {
    return res.status(400).json({ success: false, message: payment.error });
  }

  let resolvedPaymentProviderCheckout: string | null = null;
  if (payment.method === "online") {
    const requested =
      typeof body.paymentProvider === "string" ? body.paymentProvider.trim() : undefined;
    resolvedPaymentProviderCheckout = requested || defaultProvider();
    if (!(enabledProviders() as string[]).includes(resolvedPaymentProviderCheckout)) {
      return res.status(400).json({ success: false, message: "This payment option is not available" });
    }
  }

  try {
    const tokenUser = await User.findById(req.user!.sub).select("_id");
    if (!tokenUser) {
      return res.status(401).json({ success: false, message: "User account not found" });
    }
    const tokenUserId = (tokenUser as { _id: unknown })._id;

    const replay = await findReplay(idem.key);
    if (replay) {
      const owner = idempotencyOwner(tokenUserId, "");
      if (!replayAllowed(replay, owner)) {
        return res.status(409).json({ success: false, message: "Idempotency key already used" });
      }
      return replayResponse(res, replay);
    }

    const addressResult = await resolveOrderAddress({
      userId: tokenUserId,
      addressId: addressIdResult.id,
      bodyAddress: body.shippingAddress,
    });
    if ("error" in addressResult) {
      return res
        .status(addressResult.status || 400)
        .json({ success: false, message: addressResult.error });
    }

    const cart = (await Cart.findOne({ user: tokenUserId as never })) as
      | { _id: unknown; items: Array<{ productId: unknown; qty: number; size?: string }> }
      | null;
    if (!cart || !cart.items || cart.items.length === 0) {
      return res.status(400).json({ success: false, message: "Cart is empty" });
    }

    const normalized = cart.items.map((i) => ({
      productId: i.productId,
      qty: i.qty,
      size: i.size || "",
    }));

    const settings = await getCheckoutSettings();
    const estimate = await estimateSubtotal(normalized);

    let couponFailure: unknown = null;
    let couponDoc: unknown = null;
    if (!estimate.missing) {
      const couponResult = await resolveCoupon(extracted.code, estimate.subtotal as number, tokenUserId);
      if ("error" in couponResult) {
        couponFailure = couponResult;
      } else {
        couponDoc = extracted.code ? couponResult.coupon : null;
      }
    }

    if (couponFailure) {
      return void respondCouponError(res, couponFailure);
    }

    const customer = await resolveCustomer({
      orderUserId: tokenUserId,
      address: addressResult.address,
      bodyEmail: body.customerEmail,
    });
    if ("error" in customer) {
      return res
        .status(customer.status || 400)
        .json({ success: false, message: customer.error });
    }

    const extraOrderFields: Record<string, unknown> = {
      shippingAddress: addressResult.address,
      customerName: customer.customerName,
      customerEmail: customer.customerEmail,
      customerPhone: customer.customerPhone,
      paymentMethod: payment.method,
      paymentStatus: "pending",
      paymentProvider: resolvedPaymentProviderCheckout,
    };
    if ("addressId" in addressResult && addressResult.addressId) {
      extraOrderFields.shippingAddressId = addressResult.addressId;
    }
    if (idem.key) {
      extraOrderFields.idempotencyKey = idem.key;
      extraOrderFields.idempotencyOwner = idempotencyOwner(tokenUserId, customer.customerEmail);
    }

    const order = await createOrderWithStock(normalized, tokenUserId, extraOrderFields, {
      couponDoc,
      settings,
    });

    const orderObj = order as {
      items: Array<{ product: unknown; priceAtPurchase: number; qty: number; size?: string }>;
      subtotal: number;
      discount: number;
      shipping: number;
      tax: number;
      total: number;
      coupon: { code: string; type: string; value: number; amount: number } | null;
      shippingMethod: unknown;
      taxRatePercent: number;
      paymentMethod: string;
      paymentStatus: string;
    };

    const productDocs = await Product.find({
      _id: mongoose.trusted({ $in: orderObj.items.map((i) => i.product) }),
    }).select("_id name");
    const namesById = new Map(productDocs.map((p: unknown) => [String((p as { _id: unknown })._id), (p as { name: unknown }).name]));
    const summary = {
      items: orderObj.items.map((it) => ({
        productId: it.product,
        name: namesById.get(String(it.product)) || null,
        price: it.priceAtPurchase,
        qty: it.qty,
        size: it.size || "",
        lineTotal: round2(it.priceAtPurchase * it.qty),
      })),
      subtotal: orderObj.subtotal,
      discount: orderObj.discount,
      shipping: orderObj.shipping,
      tax: orderObj.tax,
      total: orderObj.total,
      coupon: orderObj.coupon
        ? {
            code: orderObj.coupon.code,
            type: orderObj.coupon.type,
            value: orderObj.coupon.value,
            amount: orderObj.coupon.amount,
          }
        : null,
      shippingMethod: orderObj.shippingMethod,
      taxRatePercent: orderObj.taxRatePercent,
      paymentMethod: orderObj.paymentMethod,
      paymentStatus: orderObj.paymentStatus,
    };

    try {
      await Cart.updateOne(
        { _id: cart._id },
        { $pull: { items: { productId: { $in: normalized.map((n) => n.productId) } } } }
      );
    } catch { void 0; }

    const populated = await populatedOrder(order);
    res.status(201).json({
      success: true,
      data: customerOrderView(populated),
      summary,
    });
    sendCreated(order);
    return;
  } catch (err) {
    if (idem.key && err && (err as CodedError).code === 11000) {
      const existing = await findReplay(idem.key);
      if (existing) {
        const owner = idempotencyOwner(req.user && req.user.sub ? req.user.sub : null, "");
        if (!replayAllowed(existing, owner)) {
          return res.status(409).json({ success: false, message: "Idempotency key already used" });
        }
        return replayResponse(res, existing);
      }
    }
    respondOrderError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/preview - public coupon/pricing preview (no order created)
// ---------------------------------------------------------------------------
router.post("/preview", orderPreviewLimiter, optionalAuth, async (req: Request, res: Response) => {
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const normalizedResult = normalizeItems(body.items);
  if ("error" in normalizedResult) {
    return res.status(400).json({ success: false, message: normalizedResult.error });
  }
  const normalized = normalizedResult.items;

  const extracted = extractCouponCode(req);
  if ("error" in extracted) {
    return res.status(400).json({ success: false, message: extracted.error });
  }

  let orderUserId: unknown = null;
  if (req.user && req.user.sub) {
    const tokenUser = await User.findById(req.user.sub).select("_id");
    if (!tokenUser) {
      return res.status(401).json({ success: false, message: "User account not found" });
    }
    orderUserId = (tokenUser as { _id: unknown })._id;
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

    let couponDoc: unknown = null;
    if (extracted.code) {
      const couponResult = await resolveCoupon(
        extracted.code,
        estimate.subtotal as number,
        orderUserId
      );
      if (respondCouponError(res, couponResult)) {
        return;
      }
      couponDoc = (couponResult as { coupon: unknown }).coupon;
      const cd = couponDoc as { usageLimit: number | null; usedCount: number } | null;
      if (
        cd &&
        cd.usageLimit !== null &&
        cd.usedCount >= cd.usageLimit
      ) {
        return res.status(409).json({
          success: false,
          message: "This coupon has reached its total usage limit",
        });
      }
    }

    const pricing = computePricing({
      subtotal: estimate.subtotal as number,
      couponDoc: couponDoc as never,
      settings: settings as never,
    });

    const p = pricing as Record<string, unknown>;
    return res.json({
      success: true,
      data: {
        subtotal: p.subtotal,
        discount: p.discount,
        shipping: p.shipping,
        shippingFree: p.shippingFree,
        taxRatePercent: p.taxRatePercent,
        tax: p.tax,
        total: p.total,
        coupon: p.couponSnapshot,
      },
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to preview pricing" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/lookup - secure guest order lookup (order number + email)
// ---------------------------------------------------------------------------
router.post("/lookup", orderLookupLimiter, async (req: Request, res: Response) => {
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const orderNumber = body.orderNumber;
  const token = body.token;
  const email = body.email;
  if (
    typeof orderNumber !== "string" ||
    !/^AP-\d{5}$/.test(orderNumber.trim())
  ) {
    return res.status(400).json({
      success: false,
      message: "A valid order number and email address are required",
    });
  }
  const isTokenPath = typeof token === "string";
  if (isTokenPath) {
    if (!ORDER_LOOKUP_TOKEN_RE.test(token)) {
      return res.status(400).json({
        success: false,
        message: "A valid order number and email address are required",
      });
    }
  } else if (!isValidEmail(email)) {
    return res.status(400).json({
      success: false,
      message: "A valid order number and email address are required",
    });
  }
  try {
    const order = await Order.findOne({ orderNumber: orderNumber.trim() }).populate(
      "items.product"
    );
    const ord = order as
      | { user?: unknown; customerEmail?: string }
      | null;
    // Account orders and non-matching emails/tokens both return the same generic 404
    // so order numbers cannot be enumerated.
    if (!order || ord?.user || !ord?.customerEmail) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (isTokenPath) {
      if (
        !verifyOrderLookup(token, orderNumber.trim(), ord.customerEmail)
      ) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    } else if (normalizeEmail(email as string) !== normalizeEmail(ord.customerEmail)) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const lookupToken = signOrderLookup(orderNumber.trim(), ord.customerEmail);
    const responseBody: Record<string, unknown> = {
      success: true,
      data: customerOrderView(order),
    };
    if (lookupToken !== null) {
      responseBody.lookupToken = lookupToken;
    }
    return res.json(responseBody);
  } catch {
    return res.status(500).json({ success: false, message: "Failed to look up order" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/orders - admin list with search / status / payment / date filters
// ---------------------------------------------------------------------------
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDateRange(
  fromRaw: unknown,
  toRaw: unknown
): { error?: string; from?: Date | null; to?: Date | null } {
  const parseOne = (raw: unknown, endOfDay: boolean): { value: Date | null; error?: string } => {
    if (typeof raw !== "string" || !raw.trim()) return { value: null };
    const rawValue = raw.trim();
    const date = new Date(rawValue);
    if (Number.isNaN(date.getTime())) return { value: null, error: "Invalid date filter" };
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

router.get("/", requireAdmin, async (req: Request, res: Response) => {
  const filter: Record<string, unknown> = {};
  const query = req.query as Record<string, unknown>;
  const { q, status, paymentStatus, from, to } = query;

  if (status !== undefined) {
    if (!(ORDER_STATUSES as readonly string[]).includes(String(status))) {
      return res.status(400).json({ success: false, message: "Invalid status filter" });
    }
    filter.status = status;
  }

  if (paymentStatus !== undefined) {
    if (!(PAYMENT_STATUSES as readonly string[]).includes(String(paymentStatus))) {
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
    const createdAt: Record<string, unknown> = {};
    if (dates.from) createdAt.$gte = dates.from;
    if (dates.to) createdAt.$lte = dates.to;
    filter.createdAt = mongoose.trusted(createdAt);
  }

  const pageRaw = query.page;
  const limitRaw = query.limit;
  const paginated = pageRaw !== undefined || limitRaw !== undefined;

  if (!paginated) {
    try {
      const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(1000).populate("items.product");
      return res.json({ success: true, count: (orders as unknown[]).length, data: orders });
    } catch {
      return res.status(500).json({ success: false, message: "Failed to fetch orders" });
    }
  }

  let page = 1;
  let limit = 20;
  if (pageRaw !== undefined) {
    const parsed = parseQueryInt(pageRaw);
    if (parsed === null || parsed < 1) {
      return res.status(400).json({ success: false, message: "Invalid pagination" });
    }
    page = parsed;
  }
  if (limitRaw !== undefined) {
    const parsed = parseQueryInt(limitRaw);
    if (parsed === null || parsed < 1 || parsed > 100) {
      return res.status(400).json({ success: false, message: "Invalid pagination" });
    }
    limit = parsed;
  }

  try {
    const total = await Order.countDocuments(filter as never);
    const orders = await Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate("items.product");
    return res.json({
      success: true,
      count: (orders as unknown[]).length,
      total,
      page,
      limit,
      data: orders,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch orders" });
  }
});

// GET /api/orders/mine - orders belonging to the authenticated user only
router.get("/mine", authRequired, async (req: Request, res: Response) => {
  try {
    const orders = await Order.find({ user: req.user!.sub })
      .sort({ createdAt: -1 })
      .populate("items.product");
    return res.json({
      success: true,
      count: (orders as unknown[]).length,
      data: (orders as unknown[]).map(customerOrderView),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch orders" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/:orderNumber/cancel
// ---------------------------------------------------------------------------
router.post("/:orderNumber/cancel", authRequired, async (req: Request, res: Response) => {
  const orderNumber = String(req.params.orderNumber ?? "");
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
    const acc = access as { isAdmin: boolean };
    const allowedFrom = acc.isAdmin ? ADMIN_CANCELLABLE : USER_CANCELLABLE;
    const ord = order as { status: string };
    if (ord.status === "cancelled") {
      return res.status(409).json({ success: false, message: "Order is already cancelled" });
    }
    if (!allowedFrom.includes(ord.status)) {
      return res.status(409).json({
        success: false,
        message: `Orders in status '${ord.status}' cannot be cancelled`,
      });
    }
    const cancelled = await cancelOrderWithStockRestore(order, allowedFrom, req.user!.sub);
    const populated = await populatedOrder(cancelled);
    res.json({ success: true, data: customerOrderView(populated) });
    sendStatusChanged(cancelled, ord.status);
    if (!acc.isAdmin) {
      notifyCancelledByCustomerAdminWrap(cancelled);
    }
    return;
  } catch (err) {
    if ((err as CodedError).code === "CANCEL_CONFLICT") {
      const current = await Order.findOne({ orderNumber }).select("status");
      const cur = current as { status?: string } | null;
      const message =
        cur && cur.status === "cancelled"
          ? "Order is already cancelled"
          : (err as CodedError).message;
      return res.status(409).json({ success: false, message });
    }
    return res.status(500).json({ success: false, message: "Failed to cancel order" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/orders/:orderNumber/notes - internal admin notes
// ---------------------------------------------------------------------------
router.post("/:orderNumber/notes", requireAdmin, async (req: Request, res: Response) => {
  const orderNumber = String(req.params.orderNumber ?? "");
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const note = body.note;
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
          adminNotes: { text: note.trim(), by: req.user!.sub, at: new Date() },
        },
      },
      { new: true }
    ).populate("items.product");
    if (!updated) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    return res.json({ success: true, data: updated });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to add note" });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/orders/:orderNumber/status - admin-only status transition
// ---------------------------------------------------------------------------
router.put("/:orderNumber/status", requireAdmin, async (req: Request, res: Response) => {
  const orderNumber = String(req.params.orderNumber ?? "");
  if (!/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order number format. Expected AP-xxxxx.",
    });
  }
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const status = body.status;
  const note = body.note;
  if (!(ORDER_STATUSES as readonly string[]).includes(String(status))) {
    return res.status(400).json({ success: false, message: "Invalid status" });
  }
  if (note !== undefined && (typeof note !== "string" || (note as string).length > 500)) {
    return res.status(400).json({ success: false, message: "Invalid note" });
  }

  try {
    const order = await Order.findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const ord = order as {
      status: string;
      paymentMethod: string;
      paymentStatus: string;
      _id: unknown;
      user?: unknown;
    };
    if (ord.status === status) {
      return res.status(409).json({ success: false, message: `Order is already '${status}'` });
    }
    const allowed = STATUS_TRANSITIONS[ord.status] || [];
    if (!allowed.includes(String(status))) {
      return res.status(409).json({
        success: false,
        message: `Invalid transition '${ord.status}' → '${status}'`,
      });
    }
    // Online orders must never enter fulfilment before a signature-verified
    // payment success. This blocks an admin (or a compromised UI) from doing
    // so; only the payment webhook can move paymentStatus to paid.
    if (
      ord.paymentMethod === "online" &&
      ONLINE_FULFILMENT_STATUSES.has(String(status)) &&
      ord.paymentStatus !== "paid"
    ) {
      return res.status(409).json({
        success: false,
        message: "Online payment is not verified yet",
      });
    }

    let updated: unknown = null;
    if (status === "cancelled") {
      updated = await cancelOrderWithStockRestore(order, [ord.status], req.user!.sub);
    } else if (status === "payment_failed") {
      updated = await terminalStatusWithStockRestore({
        order,
        allowedFrom: [ord.status],
        targetStatus: "payment_failed",
        paymentStatus: "failed",
        actorUserId: req.user!.sub,
        note: typeof note === "string" && note.trim() ? note.trim() : undefined,
      });
    } else {
      const set: Record<string, unknown> = { status };
      const history: Record<string, unknown> = {
        status,
        by: req.user!.sub,
      };
      if (typeof note === "string" && note.trim()) history.note = note.trim();
      if (status === "refunded") set.paymentStatus = "refunded";
      if (
        status === "delivered" &&
        ord.paymentMethod === "cod" &&
        ord.paymentStatus === "pending"
      ) {
        set.paymentStatus = "paid";
        set.paidAt = new Date();
      }
      updated = await Order.findOneAndUpdate(
        { _id: ord._id, status: ord.status } as never,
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
    sendStatusChanged(updated, ord.status);
    if (String(status) === "refunded") {
      notifyRefundedAdminWrap(updated);
    }
    return;
  } catch (err) {
    if ((err as CodedError).code === "CANCEL_CONFLICT") {
      const current = await Order.findOne({ orderNumber }).select("status");
      const cur = current as { status?: string } | null;
      const message =
        cur && cur.status === "cancelled"
          ? "Order is already cancelled"
          : (err as CodedError).message;
      return res.status(409).json({ success: false, message });
    }
    return res.status(500).json({ success: false, message: "Failed to update order status" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/orders/:orderNumber - order details
// ---------------------------------------------------------------------------
router.get("/:orderNumber", optionalAuth, async (req: Request, res: Response) => {
  const orderNumber = String(req.params.orderNumber ?? "");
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
    const ord = order as { user?: unknown };
    const isOwner = !!(
      ord.user &&
      req.user &&
      String(req.user.sub) === String(ord.user)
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
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch order" });
  }
});

// Returns the error side of authorizeOrderAccess as an HTTP response.
function respondAccessError(res: Response, result: unknown): boolean {
  const r = result as { ok?: boolean; error?: unknown; status?: number };
  if (r && r.ok) {
    return false;
  }
  const status = (r.error && typeof r.error === "object" && (r.error as { status?: number }).status) || r.status || 403;
  const message =
    typeof r.error === "string" ? r.error : "Not authorized";
  res.status(status as number).json({ success: false, message });
  return true;
}

export = router;
