import mongoose from "mongoose";

// Per-user redemption counter for a coupon. One document per (coupon, user)
// pair; `count` tracks how many times that user has redeemed the coupon.
// Used to enforce `Coupon.perUserLimit` atomically across concurrent checkouts.
const couponRedemptionSchema = new mongoose.Schema(
  {
    coupon: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Coupon",
      required: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    count: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true }
);

couponRedemptionSchema.index({ coupon: 1, user: 1 }, { unique: true });

const CouponRedemption = mongoose.model("CouponRedemption", couponRedemptionSchema);

export = CouponRedemption;