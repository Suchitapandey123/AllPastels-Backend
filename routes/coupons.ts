import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import Coupon = require("../models/Coupon");
import { requireAdmin } from "../middleware/auth";
import { parseQueryInt } from "../utils/pagination";

const router = Router();

const CODE_MAX = 30;
const DISCOUNT_VALUE_MAX = 100000000;

function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase();
  if (trimmed.length === 0 || trimmed.length > CODE_MAX) return null;
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(trimmed)) return null;
  return trimmed;
}

type CouponValidationResult =
  | { error: string }
  | { values: Record<string, unknown> };

function validateCouponFields(body: unknown, mode: "create" | "update"): CouponValidationResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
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
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      return { error: `Unknown field: ${key}` };
    }
  }
  if (mode === "create") {
    for (const field of ["code", "type", "value"]) {
      if (obj[field] === undefined) {
        return { error: `${field} is required` };
      }
    }
  }

  const values: Record<string, unknown> = {};

  if (obj.code !== undefined) {
    const code = normalizeCode(obj.code);
    if (!code) {
      return { error: "code must be uppercase alphanumeric (- and _ allowed), max 30 chars" };
    }
    values.code = code;
  }
  if (obj.type !== undefined) {
    if (obj.type !== "percent" && obj.type !== "fixed") {
      return { error: "type must be 'percent' or 'fixed'" };
    }
    values.type = obj.type;
  }
  if (obj.value !== undefined) {
    const v = obj.value;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > DISCOUNT_VALUE_MAX) {
      return { error: "invalid value" };
    }
    if (values.type === "percent" || (values.type === undefined && obj.type === "percent")) {
      if (v > 100) {
        return { error: "percent coupon value must be between 0 and 100" };
      }
    }
    values.value = v;
  }
  const nonNegativeNumber = (v: unknown): boolean =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (obj.minOrderAmount !== undefined) {
    if (!nonNegativeNumber(obj.minOrderAmount)) {
      return { error: "invalid minOrderAmount" };
    }
    values.minOrderAmount = obj.minOrderAmount;
  }
  if (obj.maxDiscountAmount !== undefined) {
    if (
      obj.maxDiscountAmount !== null &&
      !nonNegativeNumber(obj.maxDiscountAmount)
    ) {
      return { error: "maxDiscountAmount must be a non-negative number or null" };
    }
    values.maxDiscountAmount = obj.maxDiscountAmount;
  }
  if (obj.isActive !== undefined) {
    if (typeof obj.isActive !== "boolean") {
      return { error: "isActive must be a boolean" };
    }
    values.isActive = obj.isActive;
  }
  if (obj.expiresAt !== undefined) {
    if (obj.expiresAt === null) {
      values.expiresAt = null;
    } else {
      const d = new Date(obj.expiresAt as string | number | Date);
      if (!(obj.expiresAt instanceof Date) && isNaN(d.getTime())) {
        return { error: "expiresAt must be a date string or null" };
      }
      if (isNaN(d.getTime())) {
        return { error: "expiresAt must be a date string or null" };
      }
      values.expiresAt = d;
    }
  }
  const nonNegativeIntOrNull = (v: unknown): boolean =>
    v === null || (Number.isInteger(v) && (v as number) >= 0);
  if (obj.usageLimit !== undefined) {
    if (!nonNegativeIntOrNull(obj.usageLimit)) {
      return { error: "usageLimit must be a non-negative integer or null" };
    }
    values.usageLimit = obj.usageLimit;
  }
  if (obj.perUserLimit !== undefined) {
    if (!nonNegativeIntOrNull(obj.perUserLimit)) {
      return { error: "perUserLimit must be a non-negative integer or null" };
    }
    values.perUserLimit = obj.perUserLimit;
  }
  if (obj.firstOrderOnly !== undefined) {
    if (typeof obj.firstOrderOnly !== "boolean") {
      return { error: "firstOrderOnly must be a boolean" };
    }
    values.firstOrderOnly = obj.firstOrderOnly;
  }

  return { values };
}

// GET /api/coupons/active — public storefront feed of currently usable offers.
// Only active, unexpired, non-exhausted coupons are exposed, and only the
// fields needed for display. Checkout still re-validates every code, so this
// list can never be used to bypass eligibility rules.
const PUBLIC_ACTIVE_LIMIT = 50;

router.get("/active", async (_req: Request, res: Response) => {
  try {
    const now = new Date();
    const coupons = await Coupon.find({
      isActive: true,
      $or: [{ expiresAt: null }, { expiresAt: mongoose.trusted({ $gt: now }) }],
    })
      .sort({ createdAt: -1 })
      .limit(PUBLIC_ACTIVE_LIMIT)
      .select("code type value minOrderAmount maxDiscountAmount expiresAt usedCount usageLimit");

    const data = coupons
      .filter((coupon) => {
        const c = coupon as { usageLimit: number | null; usedCount: number };
        return c.usageLimit === null || c.usedCount < c.usageLimit;
      })
      .map((coupon) => {
        const c = coupon as {
          code: string;
          type: string;
          value: number;
          minOrderAmount: number;
          maxDiscountAmount: number | null;
          expiresAt: Date | null;
        };
        return {
          code: c.code,
          type: c.type,
          value: c.value,
          minOrderAmount: c.minOrderAmount,
          maxDiscountAmount: c.maxDiscountAmount,
          expiresAt: c.expiresAt,
        };
      });

    return res.json({ success: true, count: data.length, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load offers" });
  }
});

router.get("/", requireAdmin, async (req: Request, res: Response) => {
  try {
    const pageRaw = req.query.page;
    const limitRaw = req.query.limit;
    const paginated = pageRaw !== undefined || limitRaw !== undefined;

    if (!paginated) {
      const coupons = await Coupon.find({}).sort({ createdAt: -1 }).limit(1000);
      return res.json({ success: true, count: coupons.length, data: coupons });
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

    const total = await Coupon.countDocuments({});
    const coupons = await Coupon.find({}).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit);
    return res.json({
      success: true,
      count: coupons.length,
      total,
      page,
      limit,
      data: coupons,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch coupons" });
  }
});

router.post("/", requireAdmin, async (req: Request, res: Response) => {
  const result = validateCouponFields(req.body as unknown, "create");
  if ("error" in result) {
    return res.status(400).json({ success: false, message: result.error });
  }
  try {
    const coupon = await Coupon.create(result.values);
    return res.status(201).json({ success: true, data: coupon });
  } catch (err) {
    const e = err as { code?: number; name?: string };
    if (e?.code === 11000) {
      return res.status(409).json({ success: false, message: "A coupon with this code already exists" });
    }
    if (e?.name === "ValidationError") {
      return res.status(400).json({ success: false, message: "Invalid request data" });
    }
    return res.status(500).json({ success: false, message: "Failed to create coupon" });
  }
});

router.put("/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid coupon id" });
  }
  const result = validateCouponFields(req.body as unknown, "update");
  if ("error" in result) {
    return res.status(400).json({ success: false, message: result.error });
  }
  if (Object.keys(result.values).length === 0) {
    return res.status(400).json({ success: false, message: "At least one updatable field is required" });
  }
  try {
    const coupon = await Coupon.findById(id);
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }
    const mergedType =
      (result.values.type as string | undefined) ?? (coupon as { type: string }).type;
    const mergedValue =
      (result.values.value as number | undefined) ?? (coupon as { value: number }).value;
    if (mergedType === "percent" && mergedValue > 100) {
      return res.status(400).json({ success: false, message: "percent coupon value must be between 0 and 100" });
    }
    (coupon as { set: (v: Record<string, unknown>) => void }).set(result.values);
    await (coupon as { save: () => Promise<unknown> }).save();
    return res.json({ success: true, data: coupon });
  } catch (err) {
    const e = err as { name?: string };
    if (e?.name === "ValidationError") {
      return res.status(400).json({ success: false, message: "Invalid request data" });
    }
    return res.status(500).json({ success: false, message: "Failed to update coupon" });
  }
});

router.delete("/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid coupon id" });
  }
  try {
    const coupon = await Coupon.findByIdAndDelete(id);
    if (!coupon) {
      return res.status(404).json({ success: false, message: "Coupon not found" });
    }
    return res.json({ success: true, data: { id: coupon._id } });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to delete coupon" });
  }
});

export = router;
