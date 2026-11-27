import mongoose from "mongoose";

// Order workflow statuses. "placed" is the customer-facing "Pending" state;
// it is kept for backwards compatibility with existing orders and clients.
// The standard lifecycle is:
//   placed (Pending) -> confirmed -> processing -> shipped -> delivered
// with cancelled / payment_failed / refunded as terminal side states.
const ORDER_STATUSES = [
  "placed",
  "confirmed",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "payment_failed",
  "refunded",
] as const;

const PAYMENT_METHODS = ["cod", "online"] as const;
const PAYMENT_STATUSES = ["pending", "paid", "failed", "refunded"] as const;

const orderItemSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    qty: {
      type: Number,
      required: true,
      min: 1,
    },
    priceAtPurchase: {
      type: Number,
      required: true,
      min: 0,
    },
    // Size / variant chosen at purchase time. Optional so legacy orders and
    // products without variants remain valid.
    size: {
      type: String,
      trim: true,
      maxlength: 40,
      default: "",
    },
  },
  { _id: false }
);

// Shipping address captured by checkout. Optional so that direct POST
// /api/orders (guest or otherwise) stays valid without an address.
const shippingAddressSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    line1: { type: String, required: true, trim: true, maxlength: 200 },
    line2: { type: String, trim: true, maxlength: 200 },
    city: { type: String, required: true, trim: true, maxlength: 100 },
    state: { type: String, trim: true, maxlength: 100 },
    postalCode: { type: String, required: true, trim: true, maxlength: 20 },
    country: { type: String, required: true, trim: true, maxlength: 60 },
    phone: { type: String, trim: true, maxlength: 20 },
  },
  { _id: false }
);

// Snapshot of the coupon as applied at purchase time, so historical orders
// remain accurate even if the Coupon document is later changed or deleted.
const orderCouponSchema = new mongoose.Schema(
  {
    code: { type: String, required: true },
    type: { type: String, required: true, enum: ["percent", "fixed"] },
    value: { type: Number, required: true, min: 0 },
    amount: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

// Snapshot of the shipping rule used to price this order.
const orderShippingMethodSchema = new mongoose.Schema(
  {
    flatRate: { type: Number, required: true, min: 0 },
    freeShippingThreshold: { type: Number, min: 0, default: null },
    free: { type: Boolean, required: true },
  },
  { _id: false }
);

const orderStatusHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      required: true,
      enum: ORDER_STATUSES,
    },
    at: {
      type: Date,
      default: Date.now,
    },
    // Acting admin/user id from a verified JWT payload; null when not
    // recorded (e.g. system-initiated).
    by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Optional human-readable note attached to a transition.
    note: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
  },
  { _id: false }
);

const adminNoteSchema = new mongoose.Schema(
  {
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000,
    },
    by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    at: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

const orderSchema = new mongoose.Schema(
  {
    // Optional owner. Null for guest orders; set only from a verified JWT payload.
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    shippingAddress: {
      type: shippingAddressSchema,
    },
    // Optional pointer to the address-book entry chosen at checkout. The
    // displayed order address remains the immutable snapshot above; this
    // reference is only used to prevent deleting an address in active use.
    shippingAddressId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Address",
      default: null,
    },
    // Contact snapshot. For signed-in customers the registered email/name is
    // copied here at order time; for guests it comes from checkout.
    customerName: {
      type: String,
      trim: true,
      maxlength: 100,
      default: "",
    },
    customerEmail: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 254,
      default: "",
    },
    customerPhone: {
      type: String,
      trim: true,
      maxlength: 20,
      default: "",
    },
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      // Preserved format AP-xxxxx. Never silently changed.
      match: /^AP-\d{5}$/,
    },
    items: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: (v: unknown) => Array.isArray(v) && v.length > 0,
        message: "Order must contain at least one item",
      },
    },
    // Server-computed pricing breakdown, persisted for historical accuracy.
    // Gross merchandise subtotal (before discount, shipping and tax).
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
    discount: {
      type: Number,
      default: 0,
      min: 0,
    },
    shipping: {
      type: Number,
      default: 0,
      min: 0,
    },
    tax: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Grand total after discount, plus shipping and tax.
    total: {
      type: Number,
      required: true,
      min: 0,
    },
    coupon: {
      type: orderCouponSchema,
      default: null,
    },
    shippingMethod: {
      type: orderShippingMethodSchema,
      default: null,
    },
    taxRatePercent: {
      type: Number,
      default: null,
      min: 0,
      max: 100,
    },
    paymentMethod: {
      type: String,
      enum: PAYMENT_METHODS,
      default: "cod",
    },
    // COD orders are created pending (cash is collected on delivery). Online
    // orders stay pending until a signature-verified payment webhook confirms.
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      default: "pending",
    },
    paymentReference: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
    paymentProvider: {
      type: String,
      enum: ["razorpay", "stripe"],
      default: null,
    },
    providerOrderId: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
      index: true,
    },
    providerPaymentId: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
    },
    amountMinor: {
      type: Number,
      default: null,
    },
    currency: {
      type: String,
      trim: true,
      maxlength: 10,
      default: "INR",
    },
    processedEvents: {
      type: [String],
      default: [],
      select: false,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    // Client-generated key used to make checkout retries idempotent. Sparse
    // unique index: legacy orders and clients that do not send one are fine.
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      index: { unique: true, sparse: true },
    },
    idempotencyOwner: {
      type: String,
      default: null,
      select: false,
    },
    // Shippable workflow transitions (see STATUS_TRANSITIONS in routes/orders.js).
    status: {
      type: String,
      default: "placed",
      enum: ORDER_STATUSES,
    },
    // True once item stock has been restored after cancellation/payment
    // failure. The guarded update flips this in the same atomic write as the
    // status change, so stock can never be restored twice for one order.
    stockRestored: {
      type: Boolean,
      default: false,
    },
    // Audit trail of status changes. The initial "placed" entry is written at
    // order creation; later transitions are appended by the API.
    statusHistory: {
      type: [orderStatusHistorySchema],
      default: [],
    },
    // Internal admin-only notes. Never exposed to customer-facing endpoints
    // because /mine and guest lookup strip this field before responding.
    adminNotes: {
      type: [adminNoteSchema],
      default: [],
    },
    // Notification audit flags (best-effort; email failures never roll back
    // an order). A dedupe guard prevents repeat sends on idempotent replays.
    customerNotifiedAt: {
      type: Date,
      default: null,
    },
    adminNotifiedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

orderSchema.index({ createdAt: -1 });
orderSchema.index({ paymentStatus: 1 });
orderSchema.index({ customerEmail: 1 });

const Order = mongoose.model("Order", orderSchema);

export = Object.assign(Order, {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
});