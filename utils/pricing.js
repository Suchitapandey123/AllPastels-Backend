const Setting = require("../models/Setting");

// All monetary math is performed server-side from database values. Clients
// never supply prices, totals, tax or discount amounts; any such fields are
// ignored outright by the checkout routes.

// Half-up rounding to 2 decimal places (INR paise).
function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// Environment seeds used to create the Setting singleton on first use so the
// feature is inert (0 charge, 0% tax, no free tier) until configured.
function envDefaultSettings() {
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
      ratePercent: Number.isFinite(taxPercent) && taxPercent >= 0 && taxPercent <= 100
        ? taxPercent
        : 0,
    },
  };
}

// Loads (creating if missing) the singleton checkout settings document.
async function getCheckoutSettings() {
  const updated = await Setting.findOneAndUpdate(
    { _id: "checkout" },
    // Seed from env defaults only on first creation; never overwrite admin values.
    { $setOnInsert: envDefaultSettings() },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return updated;
}

// Structural validation for admin-supplied settings payloads.
function validateCheckoutSettingsInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }
  const allowed = ["shipping", "tax"];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      return { error: `Unknown field: ${key}` };
    }
  }
  const values = {};
  if (body.shipping !== undefined) {
    const s = body.shipping;
    if (
      !s ||
      typeof s !== "object" ||
      Array.isArray(s) ||
      s.flatRate === undefined ||
      s.freeShippingThreshold === undefined
    ) {
      return { error: "shipping.flatRate and shipping.freeShippingThreshold are required" };
    }
    if (
      typeof s.flatRate !== "number" ||
      !Number.isFinite(s.flatRate) ||
      s.flatRate < 0
    ) {
      return { error: "invalid shipping.flatRate" };
    }
    if (
      s.freeShippingThreshold !== null &&
      (typeof s.freeShippingThreshold !== "number" ||
        !Number.isFinite(s.freeShippingThreshold) ||
        s.freeShippingThreshold < 0)
    ) {
      return { error: "invalid shipping.freeShippingThreshold (number or null)" };
    }
    values.shipping = {
      flatRate: s.flatRate,
      freeShippingThreshold: s.freeShippingThreshold,
    };
  }
  if (body.tax !== undefined) {
    const t = body.tax;
    if (!t || typeof t !== "object" || Array.isArray(t) || t.ratePercent === undefined) {
      return { error: "tax.ratePercent is required" };
    }
    if (
      typeof t.ratePercent !== "number" ||
      !Number.isFinite(t.ratePercent) ||
      t.ratePercent < 0 ||
      t.ratePercent > 100
    ) {
      return { error: "invalid tax.ratePercent" };
    }
    values.tax = { ratePercent: t.ratePercent };
  }
  return { values };
}

// Validates coupon *state* rules that do not depend on pricing:
// existence, active flag and expiry. Returns { coupon } or { error, code }.
function validateCouponState(couponDoc) {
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
async function validateCouponForOrder(couponDoc, subtotal, accountUserId) {
  const state = validateCouponState(couponDoc);
  if (state.error) {
    return state;
  }
  if (subtotal < couponDoc.minOrderAmount) {
    return {
      error: `This coupon requires a minimum order of ${couponDoc.minOrderAmount}`,
      code: "COUPON_MIN_ORDER_NOT_MET",
    };
  }
  if (!accountUserId && (couponDoc.perUserLimit !== null || couponDoc.firstOrderOnly)) {
    return {
      error: "This coupon can only be used with an account",
      code: "COUPON_REQUIRES_ACCOUNT",
    };
  }
  if (accountUserId) {
    const Order = require("../models/Order");
    if (couponDoc.firstOrderOnly) {
      const prior = await Order.countDocuments({ user: accountUserId });
      if (prior > 0) {
        return {
          error: "This coupon is valid on your first order only",
          code: "COUPON_FIRST_ORDER_ONLY",
        };
      }
    }
    if (couponDoc.perUserLimit !== null) {
      const used = await Order.countDocuments({
        user: accountUserId,
        "coupon.code": couponDoc.code,
      });
      if (used >= couponDoc.perUserLimit) {
        return {
          error: "This coupon has reached its per-user usage limit",
          code: "COUPON_PER_USER_LIMIT",
        };
      }
    }
  }
  return { coupon: couponDoc };
}

// Applies a coupon to a subtotal. Only the coupon document and the
// server-computed subtotal participate; clients cannot influence the result.
function computeDiscount(couponDoc, subtotal) {
  if (!couponDoc) {
    return 0;
  }
  let discount;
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
function computePricing({ subtotal, couponDoc, settings }) {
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

module.exports = {
  round2,
  envDefaultSettings,
  getCheckoutSettings,
  validateCheckoutSettingsInput,
  validateCouponState,
  validateCouponForOrder,
  computeDiscount,
  computePricing,
};
