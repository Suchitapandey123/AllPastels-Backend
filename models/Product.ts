import mongoose from "mongoose";
import { generateSku, SKU_MAX_LENGTH } from "../utils/sku";

const productSchema = new mongoose.Schema(
  {
    // Stable stock-keeping unit. Generated from the document id when a product
    // is created without one; unique per catalog entry. Sparse so legacy
    // documents saved before this field existed stay valid.
    sku: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: SKU_MAX_LENGTH,
      unique: true,
      sparse: true,
      default: function (this: { _id?: unknown }) {
        return generateSku(this?._id);
      },
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      default: "",
    },
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    category: {
      type: String,
      required: true,
    },
    images: {
      type: [String],
      default: [],
    },
    // SEO fields. Optional on every write; empty string means "fall back to
    // the storefront defaults derived from name/description". Old documents
    // without these paths read back as "" through the schema defaults.
    metaTitle: {
      type: String,
      default: "",
      trim: true,
      maxlength: 200,
    },
    metaDescription: {
      type: String,
      default: "",
      maxlength: 500,
    },
    metaKeywords: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    // Alt text for the product's images (used by the storefront gallery).
    imageAlt: {
      type: String,
      default: "",
      trim: true,
      maxlength: 200,
    },
    stock: {
      type: Number,
      default: 0,
      min: 0,
    },
    sizes: {
      type: [String],
      default: [],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // Denormalised review aggregate maintained by routes/reviews.js. Reads
    // (product lists, cards, SEO JSON-LD) stay O(1) instead of aggregating on
    // every request. rating is rounded to one decimal for display.
    rating: {
      type: Number,
      default: 0,
      min: 0,
      max: 5,
    },
    reviewCount: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true }
);

const Product = mongoose.model("Product", productSchema);

export = Product;