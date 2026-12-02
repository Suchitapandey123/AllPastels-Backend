import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product = require("../models/Product");
import StockMovement = require("../models/StockMovement");
import { requireAdmin } from "../middleware/auth";
import { getEnv } from "../config/env";
import { normalizeSku } from "../utils/sku";

const router = Router();

// Whitelisted writable fields. Anything else in a request body is rejected so
// typos and field-injection attempts surface as explicit 400s instead of
// silently changing nothing.
const WRITABLE_FIELDS: readonly string[] = [
  "sku",
  "name",
  "description",
  "price",
  "category",
  "images",
  "stock",
  "sizes",
  "collections",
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
const COLLECTION_SLUG_MAX = 120;
const COLLECTIONS_COUNT_MAX = 50;
const COLLECTION_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMAGES_COUNT_MAX = 10;
const IMAGE_URL_MAX = 2048;
const META_TITLE_MAX = 200;
const META_DESCRIPTION_MAX = 500;
const META_KEYWORDS_MAX = 500;
const IMAGE_ALT_MAX = 200;

const DEFAULT_IMAGE_HOSTS = ["res.cloudinary.com", "images.unsplash.com"];

function getAllowedImageHosts(): string[] {
  const env = getEnv();
  const extra =
    env.IMAGE_HOST_ALLOWLIST !== undefined
      ? env.IMAGE_HOST_ALLOWLIST.split(",")
          .map((host) => host.trim().toLowerCase())
          .filter((host) => host.length > 0)
      : [];
  return [...DEFAULT_IMAGE_HOSTS, ...extra];
}

function isValidImageUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > IMAGE_URL_MAX) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return getAllowedImageHosts().includes(host);
}

function validateName(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > NAME_MAX) {
    return null;
  }
  return value.trim();
}

function validateDescription(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if (value.length > DESCRIPTION_MAX) {
    return null;
  }
  return value;
}

function validatePrice(value: unknown): number | null {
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

function validateCategory(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim().length > CATEGORY_MAX
  ) {
    return null;
  }
  return value.trim();
}

function validateStock(value: unknown): number | null {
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

function validateSizes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > SIZE_COUNT_MAX) {
    return null;
  }
  const sizes: string[] = [];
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

// Collection membership: a product may belong to several collections. Slugs
// are normalised to the same lowercase, hyphenated shape used by the
// Collection model; duplicates are collapsed. Unknown slugs are accepted so a
// product can be tagged before the collection document is created.
function validateCollections(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > COLLECTIONS_COUNT_MAX) {
    return null;
  }
  const seen = new Set<string>();
  const collections: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return null;
    }
    const slug = item.trim().toLowerCase();
    if (
      slug.length === 0 ||
      slug.length > COLLECTION_SLUG_MAX ||
      !COLLECTION_SLUG_PATTERN.test(slug)
    ) {
      return null;
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      collections.push(slug);
    }
  }
  return collections;
}

function validateImages(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > IMAGES_COUNT_MAX) {
    return null;
  }
  const images: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isValidImageUrl(item.trim())) {
      return null;
    }
    images.push(item.trim());
  }
  return images;
}

function validateIsActive(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

// SEO copy fields are optional; empty string clears them so the storefront
// falls back to its generated defaults. Max lengths match the Product schema.
function validateMetaString(maxLength: number): (value: unknown) => string | null {
  return function (value: unknown): string | null {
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

function validateSku(value: unknown): string | null {
  return normalizeSku(value);
}

// Validates a writable product payload. For create, name/price/category are
// required and stock defaults to 0. For update, only fields present in the
// body are validated and applied.
function validateProductFields(
  body: unknown,
  mode: "create" | "update"
): { success: true; values: Record<string, unknown> } | { success: false; message: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { success: false, message: "Request body must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!WRITABLE_FIELDS.includes(key)) {
      return { success: false, message: `Unknown field: ${key}` };
    }
  }

  const values: Record<string, unknown> = {};

  const requiredFields: Record<string, (v: unknown) => unknown> = {
    name: validateName,
    price: validatePrice,
    category: validateCategory,
  };
  if (mode === "create") {
    for (const field of Object.keys(requiredFields)) {
      if (obj[field] === undefined) {
        return { success: false, message: `${field.charAt(0).toUpperCase() + field.slice(1)} is required` };
      }
      const parsed = requiredFields[field]!(obj[field]);
      if (parsed === null) {
        return {
          success: false,
          message: field === "price" ? "Price must be a non-negative number" : `Invalid ${field}`,
        };
      }
      values[field] = parsed;
    }
  }

  const validations: Record<string, (v: unknown) => unknown> = {
    sku: validateSku,
    name: validateName,
    description: validateDescription,
    price: validatePrice,
    category: validateCategory,
    stock: validateStock,
    sizes: validateSizes,
    collections: validateCollections,
    images: validateImages,
    isActive: validateIsActive,
    metaTitle: validateMetaTitle,
    metaDescription: validateMetaDescription,
    metaKeywords: validateMetaKeywords,
    imageAlt: validateImageAlt,
  };
  for (const field of Object.keys(validations)) {
    if (obj[field] === undefined) continue;
    // A blank SKU means "auto-generate" on create and "leave unchanged" on
    // update; the model supplies a stable value derived from the id.
    if (field === "sku" && typeof obj[field] === "string" && obj[field].trim() === "") {
      continue;
    }
    const parsed = validations[field]!(obj[field]);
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

function readStock(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

async function isSkuInUse(sku: string, excludeId?: string): Promise<boolean> {
  const filter: Record<string, unknown> = { sku };
  if (excludeId) filter._id = mongoose.trusted({ $ne: excludeId });
  return Boolean(await Product.exists(filter));
}

async function recordStockMovement(fields: {
  product: string;
  type: "initial" | "product_update";
  mode: "set";
  quantity: number;
  delta: number;
  previousStock: number;
  newStock: number;
  reason: string;
  by: string | null;
}): Promise<void> {
  try {
    await StockMovement.create(fields);
  } catch {
    // Stock itself is already saved; a missing audit row must not fail the
    // admin's product edit.
    void 0;
  }
}

// GET /api/products — public, active products only.
// Optional ?collection=<slug> narrows the list to one collection's members.
router.get("/", async (req: Request, res: Response) => {
  const filter: Record<string, unknown> = { isActive: true };
  const rawCollection = req.query.collection;
  if (rawCollection !== undefined) {
    if (typeof rawCollection !== "string") {
      return res.status(400).json({ success: false, message: "Invalid collection" });
    }
    const collection = rawCollection.trim().toLowerCase();
    if (!COLLECTION_SLUG_PATTERN.test(collection) || collection.length > COLLECTION_SLUG_MAX) {
      return res.status(400).json({ success: false, message: "Invalid collection" });
    }
    filter.collections = collection;
  }
  try {
    const products = await Product.find(filter).sort({ createdAt: -1 });
    return res.json({
      success: true,
      count: products.length,
      data: products,
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch products",
    });
  }
});

// GET /api/products/:id — public, single active product
router.get("/:id", async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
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
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch product",
    });
  }
});

// POST /api/products — admin only
router.post("/", requireAdmin, async (req: Request, res: Response) => {
  const result = validateProductFields(req.body as unknown, "create");
  if (!result.success) {
    return res.status(400).json({ success: false, message: result.message });
  }
  try {
    if (typeof result.values.sku === "string" && (await isSkuInUse(result.values.sku))) {
      return res.status(409).json({ success: false, message: "SKU is already in use" });
    }
    const product = await Product.create(result.values as unknown as Record<string, unknown>);
    const created = product as unknown as {
      _id: unknown;
      stock?: unknown;
    };
    const initialStock = readStock(created.stock);
    if (initialStock > 0) {
      await recordStockMovement({
        product: String(created._id),
        type: "initial",
        mode: "set",
        quantity: initialStock,
        delta: initialStock,
        previousStock: 0,
        newStock: initialStock,
        reason: "Initial stock",
        by: req.user?.sub ?? null,
      });
    }
    return res.status(201).json({ success: true, data: product });
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: unknown }).name === "ValidationError"
    ) {
      return res.status(400).json({ success: false, message: "Invalid request data" });
    }
    if (err !== null && typeof err === "object" && (err as { code?: unknown }).code === 11000) {
      return res.status(409).json({ success: false, message: "SKU is already in use" });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to create product",
    });
  }
});

// PUT /api/products/:id — admin only, whitelisted partial update.
// Admins may update inactive products (e.g. to reactivate with isActive: true).
router.put("/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid product id" });
  }
  const result = validateProductFields(req.body as unknown, "update");
  if (!result.success) {
    return res.status(400).json({ success: false, message: result.message });
  }
  if (Object.keys(result.values).length === 0) {
    return res.status(400).json({
      success: false,
      message: "At least one updatable field is required",
    });
  }
  const nextStock =
    typeof result.values.stock === "number" ? result.values.stock : null;
  try {
    if (
      typeof result.values.sku === "string" &&
      (await isSkuInUse(result.values.sku, id))
    ) {
      return res.status(409).json({ success: false, message: "SKU is already in use" });
    }
    const previous =
      nextStock !== null
        ? await Product.findById(id).select("stock")
        : null;
    const product = await Product.findByIdAndUpdate(
      id,
      { $set: result.values },
      { new: true, runValidators: true }
    );
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    if (nextStock !== null) {
      const previousStock = readStock((previous as { stock?: unknown } | null)?.stock);
      const newStock = readStock((product as { stock?: unknown }).stock);
      if (newStock !== previousStock) {
        await recordStockMovement({
          product: String(product._id),
          type: "product_update",
          mode: "set",
          quantity: newStock,
          delta: newStock - previousStock,
          previousStock,
          newStock,
          reason: "Stock updated from the product form",
          by: req.user?.sub ?? null,
        });
      }
    }
    return res.json({ success: true, data: product });
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: unknown }).name === "ValidationError"
    ) {
      return res.status(400).json({ success: false, message: "Invalid request data" });
    }
    if (err !== null && typeof err === "object" && (err as { code?: unknown }).code === 11000) {
      return res.status(409).json({ success: false, message: "SKU is already in use" });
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
router.delete("/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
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
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to delete product",
    });
  }
});

export = router;