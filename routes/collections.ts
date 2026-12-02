import { Router } from "express";
import type { Request, Response } from "express";
import Collection = require("../models/Collection");
import Product = require("../models/Product");
import { requireAdmin } from "../middleware/auth";

const router = Router();

const SLUG_MAX = 120;
const TITLE_MAX = 200;
const TAGLINE_MAX = 300;
const DESCRIPTION_MAX = 5000;
const IMAGE_SLOT_MAX = 100;
const ORDER_MAX = 1000000;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const WRITABLE_FIELDS: readonly string[] = [
  "slug",
  "title",
  "tagline",
  "description",
  "imageSlot",
  "order",
  "isActive",
];

function normalizeSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const slug = value.trim().toLowerCase();
  if (slug.length === 0 || slug.length > SLUG_MAX || !SLUG_PATTERN.test(slug)) {
    return null;
  }
  return slug;
}

function validateTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.trim();
  if (title.length === 0 || title.length > TITLE_MAX) return null;
  return title;
}

function validateOptionalString(maxLength: number): (value: unknown) => string | null {
  return function (value: unknown): string | null {
    if (typeof value !== "string" || value.length > maxLength) {
      return null;
    }
    return value.trim();
  };
}

const validateTagline = validateOptionalString(TAGLINE_MAX);
const validateDescription = validateOptionalString(DESCRIPTION_MAX);
const validateImageSlot = validateOptionalString(IMAGE_SLOT_MAX);

function validateOrder(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > ORDER_MAX
  ) {
    return null;
  }
  return value;
}

function validateIsActive(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

type ValidationResult =
  | { success: true; values: Record<string, unknown> }
  | { success: false; message: string };

// Validates collection metadata. On create, slug and title are required. On
// update, the slug is intentionally immutable: product membership is stored
// as the slug, so renaming it would orphan every tagged product.
function validateCollectionFields(
  body: unknown,
  mode: "create" | "update"
): ValidationResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { success: false, message: "Request body must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!WRITABLE_FIELDS.includes(key)) {
      return { success: false, message: `Unknown field: ${key}` };
    }
  }
  if (mode === "update" && obj.slug !== undefined) {
    return { success: false, message: "Slug cannot be changed" };
  }

  const values: Record<string, unknown> = {};

  if (mode === "create") {
    const slug = normalizeSlug(obj.slug);
    if (slug === null) {
      return { success: false, message: "Invalid slug" };
    }
    values.slug = slug;
    const title = validateTitle(obj.title);
    if (title === null) {
      return { success: false, message: "Invalid title" };
    }
    values.title = title;
  }

  const validations: Record<string, (v: unknown) => unknown> = {
    title: validateTitle,
    tagline: validateTagline,
    description: validateDescription,
    imageSlot: validateImageSlot,
    order: validateOrder,
    isActive: validateIsActive,
  };
  for (const field of Object.keys(validations)) {
    if (obj[field] === undefined) continue;
    const parsed = validations[field]!(obj[field]);
    if (parsed === null) {
      return { success: false, message: `Invalid ${field}` };
    }
    values[field] = parsed;
  }

  return { success: true, values };
}

async function countProductsByCollection(): Promise<Map<string, number>> {
  const rows = await Product.aggregate<{ _id: string; count: number }>([
    { $match: { isActive: true } },
    { $unwind: "$collections" },
    { $group: { _id: "$collections", count: { $sum: 1 } } },
  ]);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (typeof row._id === "string") {
      counts.set(row._id, row.count);
    }
  }
  return counts;
}

function findCollectionProducts(slug: string) {
  return Product.find({ isActive: true, collections: slug }).sort({ createdAt: -1 });
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === 11000
  );
}

// GET /api/collections — public. Active collections in curated order, each
// with a live count of its active products.
router.get("/", async (req: Request, res: Response) => {
  try {
    const collections = await Collection.find({ isActive: true })
      .sort({ order: 1, title: 1 })
      .lean();
    const counts = await countProductsByCollection();
    return res.json({
      success: true,
      count: collections.length,
      data: collections.map((collection) => ({
        ...collection,
        productCount: counts.get(collection.slug) ?? 0,
      })),
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch collections",
    });
  }
});

// GET /api/collections/:slug/products — public. Products in one collection.
router.get("/:slug/products", async (req: Request, res: Response) => {
  const slug = normalizeSlug(req.params.slug);
  if (slug === null) {
    return res.status(400).json({ success: false, message: "Invalid collection slug" });
  }
  try {
    const collection = await Collection.findOne({ slug, isActive: true }).select("_id");
    if (!collection) {
      return res.status(404).json({ success: false, message: "Collection not found" });
    }
    const products = await findCollectionProducts(slug);
    return res.json({ success: true, count: products.length, data: products });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch collection products",
    });
  }
});

// GET /api/collections/:slug — public. Collection metadata plus its products.
router.get("/:slug", async (req: Request, res: Response) => {
  const slug = normalizeSlug(req.params.slug);
  if (slug === null) {
    return res.status(400).json({ success: false, message: "Invalid collection slug" });
  }
  try {
    const collection = await Collection.findOne({ slug, isActive: true }).lean();
    if (!collection) {
      return res.status(404).json({ success: false, message: "Collection not found" });
    }
    const products = await findCollectionProducts(slug);
    return res.json({
      success: true,
      data: {
        ...collection,
        productCount: products.length,
        products,
      },
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch collection",
    });
  }
});

// POST /api/collections — admin only.
router.post("/", requireAdmin, async (req: Request, res: Response) => {
  const result = validateCollectionFields(req.body as unknown, "create");
  if (!result.success) {
    return res.status(400).json({ success: false, message: result.message });
  }
  try {
    const slug = result.values.slug as string;
    // Explicit check so a duplicate slug is a stable 409 even before the
    // unique index has finished building on a fresh database.
    if (await Collection.exists({ slug })) {
      return res.status(409).json({ success: false, message: "Slug is already in use" });
    }
    const collection = await Collection.create(
      result.values as unknown as Record<string, unknown>
    );
    return res.status(201).json({ success: true, data: collection });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return res.status(409).json({ success: false, message: "Slug is already in use" });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to create collection",
    });
  }
});

// PUT /api/collections/:slug — admin only, partial metadata update.
router.put("/:slug", requireAdmin, async (req: Request, res: Response) => {
  const slug = normalizeSlug(req.params.slug);
  if (slug === null) {
    return res.status(400).json({ success: false, message: "Invalid collection slug" });
  }
  const result = validateCollectionFields(req.body as unknown, "update");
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
    const collection = await Collection.findOneAndUpdate(
      { slug },
      { $set: result.values },
      { returnDocument: "after", runValidators: true }
    );
    if (!collection) {
      return res.status(404).json({ success: false, message: "Collection not found" });
    }
    return res.json({ success: true, data: collection });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to update collection",
    });
  }
});

// DELETE /api/collections/:slug — admin only, soft delete. Product membership
// rows are untouched, so restoring isActive brings the same products back.
router.delete("/:slug", requireAdmin, async (req: Request, res: Response) => {
  const slug = normalizeSlug(req.params.slug);
  if (slug === null) {
    return res.status(400).json({ success: false, message: "Invalid collection slug" });
  }
  try {
    const collection = await Collection.findOneAndUpdate(
      { slug },
      { isActive: false },
      { returnDocument: "after" }
    );
    if (!collection) {
      return res.status(404).json({ success: false, message: "Collection not found" });
    }
    return res.json({
      success: true,
      data: { slug: collection.slug, isActive: collection.isActive },
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to delete collection",
    });
  }
});

export = router;
