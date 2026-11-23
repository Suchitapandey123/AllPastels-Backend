import Setting = require("../models/Setting");
import OrderModel = require("../models/Order");
import type { Types } from "mongoose";

// All monetary math is performed server-side from database values. Clients
// never supply prices, totals, tax or discount amounts; any such fields are
// ignored outright by the checkout routes.

export type CheckoutSettings = {
  shipping: { flatRate: number; freeShippingThreshold: number | null };
  tax: { ratePercent: number };
};

export type CouponLike = {
  code: string;
  type: "percent" | "fixed";
  value: number;
  minOrderAmount: number;
  maxDiscountAmount: number | null;
  isActive: boolean;
  expiresAt: Date | null;
  usageLimit: number | null;
  perUserLimit: number | null;
  firstOrderOnly: boolean;
  _id: Types.ObjectId;
};

export type CouponCheck = { coupon: CouponLike | null } | { error: string; code: string };

export type PricingResult = {
  subtotal: number;
  discount: number;
  netSubtotal: number;
  shipping: number;
  shippingFree: boolean;
  taxRatePercent: number;
  tax: number;
  total: number;
  couponSnapshot: {
    code: string;
    type: "percent" | "fixed";
    value: number;
    amount: number;
  } | null;
  shippingSnapshot: {
    flatRate: number;
    freeShippingThreshold: number | null;
    free: boolean;
  };
};

// Half-up rounding to 2 decimal places (INR paise).
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// Environment seeds used to create the Setting singleton on first use so the
// feature is inert (0 charge, 0% tax, no free tier) until configured.
export function envDefaultSettings(): CheckoutSettings {
  const flatRate = Number(process.env.DEFAULT_SHIPPING_FLAT_RATE);
  const threshold = Number(process.env.FREE_SHIPPING_THRESHOLD);
  const taxPercent = Number(process.env.DEFAULT_TAX_PERCENT);
  return {
    shipping: {
      flatRate: Number.isFinite(flatRate) && flatRate >= 0 ? flatRate : 0,
      freeShippingThreshold:
        Number.isFinite(threshold) && threshold >= 0 ? threshold : null,
    },
    tax: {
      ratePercent:
        Number.isFinite(taxPercent) && taxPercent >= 0 && taxPercent <= 100
          ? taxPercent
          : 0,
    },
  };
}

// Loads (creating if missing) the singleton checkout settings document.
export async function getCheckoutSettings() {
  const updated = await Setting.findOneAndUpdate(
    { _id: "checkout" },
    // Seed from env defaults only on first creation; never overwrite admin values.
    { $setOnInsert: envDefaultSettings() },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return updated;
}

// Structural validation for admin-supplied settings payloads.
export function validateCheckoutSettingsInput(body: unknown):
  | { error: string }
  | {
      values: {
        shipping?: CheckoutSettings["shipping"];
        tax?: CheckoutSettings["tax"];
      };
    } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const allowed = ["shipping", "tax"];
  for (const key of Object.keys(b)) {
    if (!allowed.includes(key)) {
      return { error: `Unknown field: ${key}` };
    }
  }
  const values: {
    shipping?: CheckoutSettings["shipping"];
    tax?: CheckoutSettings["tax"];
  } = {};
  if (b.shipping !== undefined) {
    const s = b.shipping;
    if (
      !s ||
      typeof s !== "object" ||
      Array.isArray(s) ||
      (s as Record<string, unknown>).flatRate === undefined ||
      (s as Record<string, unknown>).freeShippingThreshold === undefined
    ) {
      return { error: "shipping.flatRate and shipping.freeShippingThreshold are required" };
    }
    const so = s as { flatRate: unknown; freeShippingThreshold: unknown };
    if (
      typeof so.flatRate !== "number" ||
      !Number.isFinite(so.flatRate) ||
      so.flatRate < 0
    ) {
      return { error: "invalid shipping.flatRate" };
    }
    if (
      so.freeShippingThreshold !== null &&
      (typeof so.freeShippingThreshold !== "number" ||
        !Number.isFinite(so.freeShippingThreshold) ||
        so.freeShippingThreshold < 0)
    ) {
      return { error: "invalid shipping.freeShippingThreshold (number or null)" };
    }
    values.shipping = {
      flatRate: so.flatRate,
      freeShippingThreshold: so.freeShippingThreshold as number | null,
    };
  }
  if (b.tax !== undefined) {
    const t = b.tax;
    if (!t || typeof t !== "object" || Array.isArray(t) || (t as Record<string, unknown>).ratePercent === undefined) {
      return { error: "tax.ratePercent is required" };
    }
    const to = t as { ratePercent: unknown };
    if (
      typeof to.ratePercent !== "number" ||
      !Number.isFinite(to.ratePercent) ||
      to.ratePercent < 0 ||
      to.ratePercent > 100
    ) {
      return { error: "invalid tax.ratePercent" };
    }
    values.tax = { ratePercent: to.ratePercent };
  }
  return { values };
}

// Validates coupon *state* rules that do not depend on pricing:
// existence, active flag and expiry. Returns { coupon } or { error, code }.
export function validateCouponState(couponDoc: CouponLike | null | undefined): CouponCheck {
  if (!couponDoc) {
    return { error: "Invalid or unknown coupon code", code: "COUPON_NOT_FOUND" };
  }
  if (!couponDoc.isActive) {
    return { error: "This coupon is no longer active", code: "COUPON_INACTIVE" };
  }
  if (couponDoc.expiresAt && couponDoc.expiresAt.getTime() <= Date.now()) {
    return { error: "This coupon has expired", code: "COUPON_EXPIRED" };
  }
  return { coupon: couponDoc };
}

// Validates order-dependent coupon rules:
// minimum order amount, per-user limits and first-order-only restriction.
// accountUserId is null for guest orders. Returns { coupon } or { error, code }.
export async function validateCouponForOrder(
  couponDoc: CouponLike | null | undefined,
  subtotal: number,
  accountUserId: Types.ObjectId | string | null | undefined
): Promise<CouponCheck> {
  const state = validateCouponState(couponDoc);
  if ("error" in state) {
    return state;
  }
  const coupon = state.coupon;
  if (!coupon) {
    return { error: "Invalid or unknown coupon code", code: "COUPON_NOT_FOUND" };
  }
  if (subtotal < coupon.minOrderAmount) {
    return {
      error: `This coupon requires a minimum order of ${coupon.minOrderAmount}`,
      code: "COUPON_MIN_ORDER_NOT_MET",
    };
  }
  if (!accountUserId && (coupon.perUserLimit !== null || coupon.firstOrderOnly)) {
    return {
      error: "This coupon can only be used with an account",
      code: "COUPON_REQUIRES_ACCOUNT",
    };
  }
  if (accountUserId) {
    if (coupon.firstOrderOnly) {
      const prior = await OrderModel.countDocuments({ user: accountUserId });
      if (prior > 0) {
        return {
          error: "This coupon is valid on your first order only",
          code: "COUPON_FIRST_ORDER_ONLY",
        };
      }
    }
    if (coupon.perUserLimit !== null) {
      const used = await OrderModel.countDocuments({
        user: accountUserId,
        "coupon.code": coupon.code,
      });
      if (used >= coupon.perUserLimit) {
        return {
          error: "This coupon has reached its per-user usage limit",
          code: "COUPON_PER_USER_LIMIT",
        };
      }
    }
  }
  return { coupon };
}

// Applies a coupon to a subtotal. Only the coupon document and the
// server-computed subtotal participate; clients cannot influence the result.
export function computeDiscount(couponDoc: CouponLike | null | undefined, subtotal: number): number {
  if (!couponDoc) {
    return 0;
  }
  let discount: number;
  if (couponDoc.type === "percent") {
    discount = (subtotal * couponDoc.value) / 100;
  } else {
    discount = couponDoc.value;
  }
  if (couponDoc.maxDiscountAmount !== null) {
    discount = Math.min(discount, couponDoc.maxDiscountAmount);
  }
  // Never discount below zero merchandise value.
  discount = Math.min(Math.max(discount, 0), subtotal);
  return round2(discount);
}

// Full checkout pricing breakdown from server-side values only.
export function computePricing(params: {
  subtotal: number;
  couponDoc: CouponLike | null | undefined;
  settings: CheckoutSettings;
}): PricingResult {
  const { subtotal, couponDoc, settings } = params;
  const discount = round2(computeDiscount(couponDoc, subtotal));
  const netSubtotal = round2(subtotal - discount);

  const flatRate = round2(settings.shipping.flatRate);
  const threshold = settings.shipping.freeShippingThreshold;
  const shipping =
    threshold !== null && subtotal >= threshold ? 0 : flatRate;

  // Tax is a flat percent on the discounted merchandise subtotal only.
  const taxRatePercent = round2(settings.tax.ratePercent);
  const tax = round2((netSubtotal * taxRatePercent) / 100);
  const total = round2(netSubtotal + shipping + tax);

  return {
    subtotal: round2(subtotal),
    discount,
    netSubtotal,
    shipping,
    shippingFree: shipping === 0 && flatRate > 0,
    taxRatePercent,
    tax,
    total,
    couponSnapshot: couponDoc
      ? {
          code: couponDoc.code,
          type: couponDoc.type,
          value: couponDoc.value,
          amount: discount,
        }
      : null,
    shippingSnapshot: {
      flatRate,
      freeShippingThreshold: threshold,
      free: shipping === 0,
    },
  };
}