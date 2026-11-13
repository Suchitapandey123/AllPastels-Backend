const express = require("express");
const mongoose = require("mongoose");
const Coupon = require("../models/Coupon");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();

// Admin-only coupon management. Coupon creation and updates happen exclusively
// here; checkout routes only ever read coupon documents by code.

const CODE_MAX = 30;
const DISCOUNT_VALUE_MAX = 100000000;

function normalizeCode(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase();
  if (trimmed.length === 0 || trimmed.length > CODE_MAX) return null;
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(trimmed)) return null;
  return trimmed;
}

// Validates a coupon payload. mode "create" requires code/type/value; "update"
// only validates fields present in the body. Returns { error } or { values }.
function validateCouponFields(body, mode) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }
  const allowed = [
    "code",
    "type",
    "value",
    "minOrderAmount",
    "maxDiscountAmount",
    "isActive",
    "expiresAt",
    "usageLimit",
    "perUserLimit",
    "firstOrderOnly",
  ];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      return { error: `Unknown field: ${key}` };
    }
  }
  if (mode === "create") {
    for (const field of ["code", "type", "value"]) {
      if (body[field] === undefined) {
        return { error: `${field} is required` };
      }
    }
  }

  const values = {};

  if (body.code !== undefined) {
    const code = normalizeCode(body.code);
    if (!code) {
      return { error: "code must be uppercase alphanumeric (- and _ allowed), max 30 chars" };
    }
    values.code = code;
  }
  if (body.type !== undefined) {
    if (body.type !== "percent" && body.type !== "fixed") {
      return { error: "type must be 'percent' or 'fixed'" };
    }
    values.type = body.type;
  }
  if (body.value !== undefined) {
    const v = body.value;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > DISCOUNT_VALUE_MAX) {
      return { error: "invalid value" };
    }
    if (values.type === "percent" || (values.type === undefined && body.type === "percent")) {
      if (v > 100) {
        return { error: "percent coupon value must be between 0 and 100" };
      }
    }
    values.value = v;
  }
  const nonNegativeNumber = (v) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (body.minOrderAmount !== undefined) {
    if (!nonNegativeNumber(body.minOrderAmount)) {
      return { error: "invalid minOrderAmount" };
    }
    values.minOrderAmount = body.minOrderAmount;
  }
  if (body.maxDiscountAmount !== undefined) {
    if (
      body.maxDiscountAmount !== null &&
      !nonNegativeNumber(body.maxDiscountAmount)
    ) {
      return { error: "maxDiscountAmount must be a non-negative number or null" };
    }
    values.maxDiscountAmount = body.maxDiscountAmount;
  }
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean") {
      return { error: "isActive must be a boolean" };
    }
    values.isActive = body.isActive;
  }
  if (body.expiresAt !== undefined) {
    if (body.expiresAt === null) {
      values.expiresAt = null;
    } else {
      const d = new Date(body.expiresAt);
      if (!(body.expiresAt instanceof Date) && isNaN(d.getTime())) {
        return { error: "expiresAt must be a date string or null" };
      }
      if (isNaN(d.getTime())) {
        return { error: "expiresAt must be a date string or null" };
      }
      values.expiresAt = d;
    }
  }
  const nonNegativeIntOrNull = (v) =>
    v === null || (Number.isInteger(v) && v >= 0);
  if (body.usageLimit !== undefined) {
    if (!nonNegativeIntOrNull(body.usageLimit)) {
      return { error: "usageLimit must be a non-negative integer or null" };
    }
    values.usageLimit = body.usageLimit;
  }
  if (body.perUserLimit !== undefined) {
    if (!nonNegativeIntOrNull(body.perUserLimit)) {
      return { error: "perUserLimit must be a non-negative integer or null" };
    }
    values.perUserLimit = body.perUserLimit;
  }
  if (body.firstOrderOnly !== undefined) {
    if (typeof body.firstOrderOnly !== "boolean") {
      return { error: "firstOrderOnly must be a boolean" };
    }
    values.firstOrderOnly = body.firstOrderOnly;
  }

  return { values };
}

// GET /api/coupons — admin list.
router.get("/", requireAdmin, async (req, res) => {
  try {
    const coupons = await Coupon.find({}).sort({ createdAt: -1 });
    return res.json({ success: true, count: coupons.length, data: coupons });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch coupons" });
  }
});

// POST /api/coupons — admin create.
router.post("/", requireAdmin, async (req, res) => {
  const result = validateCouponFields(req.body, "create");
  if (result.error) {
    return res.status(400).json({ success: false, message: result.error });
  }
  try {
    const coupon = await Coupon.create(result.values);
    return res.status(201).json({ success: true, data: coupon });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: "A coupon with this code already exists" });
    }
    if (err.name === "ValidationError") {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({ success: false, message: "Failed to create coupon" });
  }
});

// PUT /api/coupons/:id — admin partial update.
router.put("/:id", requireAdmin, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid coupon id" });
  }
  const result = validateCouponFields(req.body, "update");
  if (result.error) {
    return res.status(400).json({ success: false, message: result.error });
  }
  if (Object.keys(result.values).length === 0) {
    return res.status(400).json({ success: false, message: "At least one updatable field is required" });
  }
  try {
    const coupon = await Coupon.findByIdAndUpdate(
      req.params.id,
      { $set: result.values },
      { new: true, runValidators: true }
    );
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }
    return res.json({ success: true, data: coupon });
  } catch (err) {
    if (err.name === "ValidationError") {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({ success: false, message: "Failed to update coupon" });
  }
});

// DELETE /api/coupons/:id — admin hard delete. Orders store a coupon snapshot,
// so historical order totals remain accurate after deletion.
router.delete("/:id", requireAdmin, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid coupon id" });
  }
  try {
    const coupon = await Coupon.findByIdAndDelete(req.params.id);
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }
    return res.json({ success: true, data: { id: coupon._id } });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to delete coupon" });
  }
});

module.exports = router;
