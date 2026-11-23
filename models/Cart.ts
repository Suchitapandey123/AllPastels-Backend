import mongoose from "mongoose";

const cartItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    qty: {
      type: Number,
      required: true,
      min: 1,
    },
    // Optional size/variant. Older clients that only send productId keep
    // working; checkout snapshots the size onto the order when present.
    size: {
      type: String,
      trim: true,
      maxlength: 40,
      default: "",
    },
  },
  { _id: false }
);

// One persistent cart per user. Items store only product reference and
// quantity; prices are always resolved from the current Product document,
// never from client input.
const cartSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },
    items: {
      type: [cartItemSchema],
      default: [],
    },
  },
  { timestamps: true }
);

const Cart = mongoose.model("Cart", cartSchema);

export = Cart;