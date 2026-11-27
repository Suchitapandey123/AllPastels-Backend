import mongoose from "mongoose";

// Singleton checkout configuration document (_id: "checkout"). Holds the
// server-side shipping and tax rules used at checkout time. Rates are never
// accepted from clients; admins update them through the settings route and
// they may also be seeded from environment variables on first read.
const settingSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      default: "checkout",
      enum: ["checkout"],
    },
    shipping: {
      // Flat charge applied per order (INR).
      flatRate: {
        type: Number,
        default: 0,
        min: 0,
      },
      // Subtotal at or above which shipping is free; null = never free.
      freeShippingThreshold: {
        type: Number,
        min: 0,
        default: null,
      },
    },
    tax: {
      // Flat percent applied to (subtotal - discount). Percent, not fraction.
      ratePercent: {
        type: Number,
        default: 0,
        min: 0,
        max: 100,
      },
    },
    inventory: {
      // Products with 1..(threshold - 1) units are shown as low stock in the
      // admin panel. Zero-stock products are always reported separately.
      lowStockThreshold: {
        type: Number,
        default: 10,
        min: 0,
        max: 100000,
      },
    },
  },
  { timestamps: true }
);

const Setting = mongoose.model("Setting", settingSchema);

export = Setting;
