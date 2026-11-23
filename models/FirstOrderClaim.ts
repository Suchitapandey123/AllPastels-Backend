import mongoose from "mongoose";

// Records that a user has already placed an order, so that coupons marked
// `firstOrderOnly` can be enforced atomically across concurrent checkouts.
const firstOrderClaimSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  { timestamps: true }
);

firstOrderClaimSchema.index({ user: 1 }, { unique: true });

const FirstOrderClaim = mongoose.model("FirstOrderClaim", firstOrderClaimSchema);

export = FirstOrderClaim;