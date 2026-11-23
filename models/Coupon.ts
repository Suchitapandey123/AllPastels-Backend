import mongoose from "mongoose";

// Server-side coupon definition. Clients only ever submit the `code` string;
// every other field here is created/updated through admin routes.
const couponSchema = new mongoose.Schema(
  {
    // Uppercased and trimmed; unique index enforces no duplicates.
    code: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      maxlength: 30,
      match: /^[A-Z0-9][A-Z0-9_-]*$/,
    },
    // "percent" = value% off subtotal; "fixed" = flat value off subtotal.
    type: {
      type: String,
      required: true,
      enum: ["percent", "fixed"],
    },
    value: {
      type: Number,
      required: true,
      min: 0,
    },
    // Minimum merchandise subtotal required to use the coupon.
    minOrderAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Optional cap on the discount amount (useful for percent coupons).
    maxDiscountAmount: {
      type: Number,
      min: 0,
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // null = never expires.
    expiresAt: {
      type: Date,
      default: null,
    },
    // Total max redemptions across all users; null = unlimited.
    usageLimit: {
      type: Number,
      min: 0,
      default: null,
    },
    // Max redemptions per user; null = unlimited. Requires an account.
    perUserLimit: {
      type: Number,
      min: 0,
      default: null,
    },
    // Usable only by users with no previous (any-status) orders.
    firstOrderOnly: {
      type: Boolean,
      default: false,
    },
    usedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true }
);

// percent coupons must have value 1..100; fixed coupons any non-negative amount.
couponSchema.path("value").validate(function (this: { type?: unknown }, value: number) {
  if (this.type === "percent") {
    return Number.isFinite(value) && value >= 0 && value <= 100;
  }
  return Number.isFinite(value) && value >= 0;
}, "Invalid coupon value");

const Coupon = mongoose.model("Coupon", couponSchema);

export = Coupon;