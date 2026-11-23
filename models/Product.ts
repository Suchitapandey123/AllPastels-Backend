import mongoose from "mongoose";

const productSchema = new mongoose.Schema(
  {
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
  },
  { timestamps: true }
);

const Product = mongoose.model("Product", productSchema);

export = Product;