import mongoose from "mongoose";

// A curated collection of products. This mirrors the storefront's existing
// Collection model (slug/title/tagline/description/imageSlot). Membership is
// not stored here: each Product carries a `collections` array of these slugs,
// so a product can belong to any number of collections without duplication.
const collectionSchema = new mongoose.Schema(
  {
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      maxlength: 120,
      match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    tagline: {
      type: String,
      default: "",
      trim: true,
      maxlength: 300,
    },
    description: {
      type: String,
      default: "",
      maxlength: 5000,
    },
    imageSlot: {
      type: String,
      default: "",
      trim: true,
      maxlength: 100,
    },
    // Curated display order on the collections index (lower first).
    order: {
      type: Number,
      default: 0,
      min: 0,
      max: 1000000,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

collectionSchema.index({ isActive: 1, order: 1, title: 1 });

const Collection = mongoose.model("Collection", collectionSchema);

export = Collection;
