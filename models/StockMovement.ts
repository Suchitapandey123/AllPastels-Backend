import mongoose from "mongoose";

// Audit trail for every change to a product's stock. Stock itself stays on the
// Product document (single source of truth); these records only explain how it
// moved, so the inventory screen can show a complete history.
const MOVEMENT_TYPES = [
  "adjustment",
  "order",
  "cancellation",
  "product_update",
  "initial",
] as const;

const MOVEMENT_MODES = ["add", "remove", "set"] as const;

const stockMovementSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: MOVEMENT_TYPES,
      required: true,
    },
    // Present for manual adjustments; null for order-driven movements.
    mode: {
      type: String,
      enum: MOVEMENT_MODES,
      default: null,
    },
    // Quantity requested by the action (positive integer). For orders this is
    // the number of units sold; for adjustments it is the add/remove/set value.
    quantity: {
      type: Number,
      required: true,
      min: 0,
    },
    // Signed change actually applied to stock (positive increases stock).
    delta: {
      type: Number,
      required: true,
    },
    previousStock: {
      type: Number,
      required: true,
      min: 0,
    },
    newStock: {
      type: Number,
      required: true,
      min: 0,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    note: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    // Order number, adjustment reference, etc. Kept as a short string so the
    // history remains readable even if the referenced document is gone.
    reference: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

stockMovementSchema.index({ product: 1, createdAt: -1 });
stockMovementSchema.index({ createdAt: -1 });
stockMovementSchema.index({ type: 1, createdAt: -1 });

const StockMovement = mongoose.model("StockMovement", stockMovementSchema);

export = Object.assign(StockMovement, {
  MOVEMENT_TYPES,
  MOVEMENT_MODES,
});
