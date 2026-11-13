const express = require("express");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();

// Whitelisted writable fields. Anything else in a request body is rejected so
// typos and field-injection attempts surface as explicit 400s instead of
// silently changing nothing.
const WRITABLE_FIELDS = [
  "name",
  "description",
  "price",
  "category",
  "images",
  "stock",
  "sizes",
  "isActive",
  "metaTitle",
  "metaDescription",
  "metaKeywords",
  "imageAlt",
];

const NAME_MAX = 200;
const DESCRIPTION_MAX = 5000;
const CATEGORY_MAX = 100;
const PRICE_MAX = 10000000;
const STOCK_MAX = 10000000;
const SIZE_MAX = 30;
const SIZE_COUNT_MAX = 20;
const IMAGES_COUNT_MAX = 10;
const IMAGE_URL_MAX = 2048;
const META_TITLE_MAX = 200;
const META_DESCRIPTION_MAX = 500;
const META_KEYWORDS_MAX = 500;
const IMAGE_ALT_MAX = 200;

function isValidImageUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > IMAGE_URL_MAX) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch (err) {
    return false;
  }
}

function validateName(value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > NAME_MAX) {
    return null;
  }
  return value.trim();
}

function validateDescription(value) {
  if (typeof value !== "string") {
    return null;
  }
  if (value.length > DESCRIPTION_MAX) {
    return null;
  }
  return value;
}

function validatePrice(value) {
  // Strict number type: string/boolean prices are rejected, not coerced.
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > PRICE_MAX
  ) {
    return null;
  }
  return value;
}

function validateCategory(value) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim().length > CATEGORY_MAX
  ) {
    return null;
  }
  return value.trim();
}

function validateStock(value) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > STOCK_MAX
  ) {
    return null;
  }
  return value;
}

function validateSizes(value) {
  if (!Array.isArray(value) || value.length > SIZE_COUNT_MAX) {
    return null;
  }
  const sizes = [];
  for (let item of value) {
    if (typeof item !== "string") {
      return null;
    }
    item = item.trim();
    if (item.length === 0 || item.length > SIZE_MAX) {
      return null;
    }
    sizes.push(item);
  }
  return sizes;
}

function validateImages(value) {
  if (!Array.isArray(value) || value.length > IMAGES_COUNT_MAX) {
    return null;
  }
  const images = [];
  for (let item of value) {
    if (typeof item !== "string" || !isValidImageUrl(item.trim())) {
      return null;
    }
    images.push(item.trim());
  }
  return images;
}

function validateIsActive(value) {
  return typeof value === "boolean" ? value : null;
}

// SEO copy fields are optional; empty string clears them so the storefront
// falls back to its generated defaults. Max lengths match the Product schema.
function validateMetaString(maxLength) {
  return function (value) {
    if (typeof value !== "string" || value.length > maxLength) {
      return null;
    }
    return value.trim();
  };
}

const validateMetaTitle = validateMetaString(META_TITLE_MAX);
const validateMetaDescription = validateMetaString(META_DESCRIPTION_MAX);
const validateMetaKeywords = validateMetaString(META_KEYWORDS_MAX);
const validateImageAlt = validateMetaString(IMAGE_ALT_MAX);

// Validates a writable product payload. For create, name/price/category are
// required and stock defaults to 0. For update, only fields present in the
// body are validated and applied.
function validateProductFields(body, mode) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { success: false, message: "Request body must be a JSON object" };
  }
  for (const key of Object.keys(body)) {
    if (!WRITABLE_FIELDS.includes(key)) {
      return { success: false, message: `Unknown field: ${key}` };
    }
  }

  const values = {};

  const requiredFields = {
    name: validateName,
    price: validatePrice,
    category: validateCategory,
  };
  if (mode === "create") {
    for (const field of Object.keys(requiredFields)) {
      if (body[field] === undefined) {
        return { success: false, message: `${field.charAt(0).toUpperCase() + field.slice(1)} is required` };
      }
      const parsed = requiredFields[field](body[field]);
      if (parsed === null) {
        return {
          success: false,
          message: field === "price" ? "Price must be a non-negative number" : `Invalid ${field}`,
        };
      }
      values[field] = parsed;
    }
  }

  const validations = {
    name: validateName,
    description: validateDescription,
    price: validatePrice,
    category: validateCategory,
    stock: validateStock,
    sizes: validateSizes,
    images: validateImages,
    isActive: validateIsActive,
    metaTitle: validateMetaTitle,
    metaDescription: validateMetaDescription,
    metaKeywords: validateMetaKeywords,
    imageAlt: validateImageAlt,
  };
  for (const field of Object.keys(validations)) {
    if (body[field] === undefined) continue;
    const parsed = validations[field](body[field]);
    if (parsed === null) {
      return { success: false, message: `Invalid ${field}` };
    }
    values[field] = parsed;
  }

  if (mode === "create") {
    // Schema defaults handle omitted optionals (description "", stock 0).
    if (values.description === undefined) values.description = "";
    if (values.stock === undefined) values.stock = 0;
  }

  return { success: true, values };
}

// GET /api/products — public, active products only
router.get("/", async (req, res) => {
  try {
    const products = await Product.find({ isActive: true }).sort({ createdAt: -1 });
    return res.json({
      success: true,
      count: products.length,
      data: products,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch products",
    });
  }
});

// GET /api/products/:id — public, single active product
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid product id",
    });
  }
  try {
    const product = await Product.findOne({ _id: id, isActive: true });
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }
    return res.json({ success: true, data: product });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch product",
    });
  }
});

// POST /api/products — admin only
router.post("/", requireAdmin, async (req, res) => {
  const result = validateProductFields(req.body, "create");
  if (!result.success) {
    return res.status(400).json({ success: false, message: result.message });
  }
  try {
    const product = await Product.create(result.values);
    return res.status(201).json({ success: true, data: product });
  } catch (err) {
    if (err.name === "ValidationError") {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to create product",
    });
  }
});

// PUT /api/products/:id — admin only, whitelisted partial update.
// Admins may update inactive products (e.g. to reactivate with isActive: true).
router.put("/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid product id" });
  }
  const result = validateProductFields(req.body, "update");
  if (!result.success) {
    return res.status(400).json({ success: false, message: result.message });
  }
  if (Object.keys(result.values).length === 0) {
    return res.status(400).json({
      success: false,
      message: "At least one updatable field is required",
    });
  }
  try {
    const product = await Product.findByIdAndUpdate(
      id,
      { $set: result.values },
      { new: true, runValidators: true }
    );
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    return res.json({ success: true, data: product });
  } catch (err) {
    if (err.name === "ValidationError") {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to update product",
    });
  }
});

// DELETE /api/products/:id — admin only, soft delete (isActive: false).
// Stock decrements from orders are untouched; order history keeps its
// items.product references intact.
router.delete("/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid product id" });
  }
  try {
    const product = await Product.findByIdAndUpdate(
      id,
      { isActive: false },
      { new: true }
    );
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    return res.json({
      success: true,
      data: { id: product._id, isActive: product.isActive },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to delete product",
    });
  }
});

module.exports = router;
