import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product = require("../models/Product");
import Review = require("../models/Review");
import User = require("../models/User");
import Order = require("../models/Order");
import { authRequired, optionalAuth, requireAdmin } from "../middleware/auth";

const router = Router();

const REVIEW_LIMIT_MAX = 50;
const ADMIN_LIMIT_MAX = 100;
const TITLE_MIN = 3;
const TITLE_MAX = 120;
const BODY_MIN = 10;
const BODY_MAX = 2000;
const SIZE_MAX = 40;
const WRITABLE_FIELDS = ["rating", "title", "body", "sizePurchased"];

interface ReviewDoc {
  _id: unknown;
  product: unknown;
  user: unknown;
  authorName: string;
  rating: number;
  title: string;
  body: string;
  sizePurchased?: string;
  verifiedPurchase?: boolean;
  helpful?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
  deleteOne: () => Promise<unknown>;
  save: () => Promise<unknown>;
}

interface ReviewSummary {
  average: number;
  total: number;
  breakdown: Array<{ stars: number; count: number; percent: number }>;
  recommended: number;
}

interface ReviewValues {
  rating: number;
  title: string;
  body: string;
  sizePurchased: string;
}

function isValidObjectId(value: unknown): boolean {
  return mongoose.Types.ObjectId.isValid(value as string);
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

// Serialises a review document for the storefront. `viewerId` is the signed-in
// user (or null) and drives the `mine` flag used to show edit/delete controls.
function serializeReview(doc: unknown, viewerId?: unknown) {
  const r = doc as ReviewDoc;
  const created = r.createdAt ? new Date(r.createdAt as string | number | Date) : null;
  const updated = r.updatedAt ? new Date(r.updatedAt as string | number | Date) : null;
  const edited = Boolean(created && updated && updated.getTime() > created.getTime());

  return {
    id: String(r._id),
    productId: String(r.product),
    author: r.authorName,
    rating: r.rating,
    title: r.title,
    body: r.body,
    sizePurchased: r.sizePurchased || "",
    verifiedPurchase: Boolean(r.verifiedPurchase),
    helpful: r.helpful || 0,
    date: (created || new Date()).toISOString(),
    edited,
    mine: Boolean(viewerId) && String(r.user) === String(viewerId),
  };
}

function serializeAdminReview(doc: unknown) {
  const r = doc as ReviewDoc & {
    product: { _id?: unknown; name?: string } | unknown;
  };
  const product = r.product as { _id?: unknown; name?: string } | null;
  return {
    id: String(r._id),
    product: {
      id: product && product._id ? String(product._id) : String(r.product),
      name: product && product.name ? product.name : "(deleted product)",
    },
    author: r.authorName,
    rating: r.rating,
    title: r.title,
    body: r.body,
    sizePurchased: r.sizePurchased || "",
    verifiedPurchase: Boolean(r.verifiedPurchase),
    helpful: r.helpful || 0,
    date: (r.createdAt ? new Date(r.createdAt as string | number | Date) : new Date()).toISOString(),
    edited: Boolean(
      r.createdAt &&
        r.updatedAt &&
        new Date(r.updatedAt as string | number | Date).getTime() >
          new Date(r.createdAt as string | number | Date).getTime()
    ),
  };
}

// Validates a create/update payload. Unknown fields are rejected so typos and
// field injection surface as explicit 400s instead of silently doing nothing.
function validateReviewPayload(
  raw: unknown
): { success: false; message: string } | { success: true; values: ReviewValues } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { success: false, message: "Request body must be a JSON object" };
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!WRITABLE_FIELDS.includes(key)) {
      return { success: false, message: `Unknown field: ${key}` };
    }
  }

  const { rating, title, body: reviewBody, sizePurchased } = body;

  if (
    typeof rating !== "number" ||
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 5
  ) {
    return { success: false, message: "Rating must be a whole number from 1 to 5" };
  }
  if (typeof title !== "string") {
    return { success: false, message: "Title is required" };
  }
  const cleanTitle = title.trim();
  if (cleanTitle.length < TITLE_MIN || cleanTitle.length > TITLE_MAX) {
    return {
      success: false,
      message: `Title must be between ${TITLE_MIN} and ${TITLE_MAX} characters`,
    };
  }
  if (typeof reviewBody !== "string") {
    return { success: false, message: "Review text is required" };
  }
  const cleanBody = reviewBody.trim();
  if (cleanBody.length < BODY_MIN || cleanBody.length > BODY_MAX) {
    return {
      success: false,
      message: `Review must be between ${BODY_MIN} and ${BODY_MAX} characters`,
    };
  }

  let cleanSize = "";
  if (sizePurchased !== undefined) {
    if (typeof sizePurchased !== "string" || sizePurchased.length > SIZE_MAX) {
      return { success: false, message: "Invalid size" };
    }
    cleanSize = sizePurchased.trim();
  }

  return {
    success: true,
    values: {
      rating,
      title: cleanTitle,
      body: cleanBody,
      sizePurchased: cleanSize,
    },
  };
}

// Aggregates every review for a product into the storefront summary shape.
async function summarize(productId: unknown): Promise<ReviewSummary> {
  const rows = (await Review.aggregate([
    { $match: { product: new mongoose.Types.ObjectId(String(productId)) } },
    { $group: { _id: "$rating", count: { $sum: 1 } } },
  ])) as Array<{ _id: number; count: number }>;

  const byStars = new Map(rows.map((row) => [row._id, row.count] as const));
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const weighted = rows.reduce((sum, row) => sum + row._id * row.count, 0);
  const average = total === 0 ? 0 : roundOne(weighted / total);

  const breakdown = [5, 4, 3, 2, 1].map((stars) => {
    const count = byStars.get(stars) || 0;
    return {
      stars,
      count,
      percent: total === 0 ? 0 : Math.round((count / total) * 100),
    };
  });

  const positive = (byStars.get(5) || 0) + (byStars.get(4) || 0);
  const recommended = total === 0 ? 0 : Math.round((positive / total) * 100);

  return { average, total, breakdown, recommended };
}

// Keeps the denormalised Product.rating / Product.reviewCount in lockstep with
// the review collection after every mutation.
async function syncProductRating(productId: unknown, summary: ReviewSummary): Promise<void> {
  await Product.findByIdAndUpdate(productId, {
    $set: { rating: summary.average, reviewCount: summary.total },
  });
}

async function findActiveProduct(productId: unknown) {
  if (!isValidObjectId(productId)) return null;
  return Product.findOne({ _id: productId as string, isActive: true }).select("_id");
}

async function hasDeliveredPurchase(userId: string, productId: string): Promise<boolean> {
  const order = await Order.exists({
    user: userId,
    "items.product": productId,
    status: "delivered",
  });
  return Boolean(order);
}

// GET /api/products/:productId/reviews - public, paginated reviews + summary.
// Optional auth adds `mine` flags without requiring a token.
router.get("/products/:productId/reviews", optionalAuth, async (req: Request, res: Response) => {
  const productId = req.params.productId;
  const product = await findActiveProduct(productId);
  if (!product) {
    return res.status(404).json({ success: false, message: "Product not found" });
  }

  const query = req.query as Record<string, unknown>;
  const page = clampInt(query.page, 1, 1, 100000);
  const limit = clampInt(query.limit, 6, 1, REVIEW_LIMIT_MAX);
  const sortMap: Record<string, Record<string, 1 | -1>> = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    highest: { rating: -1, createdAt: -1 },
    lowest: { rating: 1, createdAt: -1 },
  };
  const sort = sortMap[String(query.sort)] || sortMap.newest;

  try {
    const productDocId = String((product as { _id: unknown })._id);
    const [total, docs, summary] = await Promise.all([
      Review.countDocuments({ product: productDocId }),
      Review.find({ product: productDocId })
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit),
      summarize(productDocId),
    ]);
    const pageCount = Math.max(1, Math.ceil(total / limit));

    return res.json({
      success: true,
      data: {
        ...summary,
        reviews: (docs as unknown[]).map((doc) => serializeReview(doc, req.user && req.user.sub)),
        page,
        limit,
        pageCount,
      },
    });
  } catch {
    return res
      .status(500)
      .json({ success: false, message: "Failed to load reviews" });
  }
});

// GET /api/products/:productId/reviews/mine - the caller's own review.
router.get(
  "/products/:productId/reviews/mine",
  authRequired,
  async (req: Request, res: Response) => {
    const productId = req.params.productId;
    const product = await findActiveProduct(productId);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }
    try {
      const productDocId = String((product as { _id: unknown })._id);
      const [review, summary] = await Promise.all([
        Review.findOne({ product: productDocId, user: String(req.user!.sub) }),
        summarize(productDocId),
      ]);
      return res.json({
        success: true,
        data: {
          ...summary,
          review: review ? serializeReview(review, String(req.user!.sub)) : null,
        },
      });
    } catch {
      return res
        .status(500)
        .json({ success: false, message: "Failed to load your review" });
    }
  }
);

// POST /api/products/:productId/reviews - create the caller's review.
router.post(
  "/products/:productId/reviews",
  authRequired,
  async (req: Request, res: Response) => {
    const productId = req.params.productId;
    const product = await findActiveProduct(productId);
    if (!product) {
      return res
        .status(404)
        .json({ success: false, message: "Product not found" });
    }

    const parsed = validateReviewPayload(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: parsed.message });
    }

    try {
      const productDocId = String((product as { _id: unknown })._id);
      const existing = await Review.findOne({
        product: productDocId,
        user: String(req.user!.sub),
      }).select("_id");
      if (existing) {
        return res.status(409).json({
          success: false,
          message: "You have already reviewed this product. Edit your review instead.",
        });
      }

      const user = await User.findById(String(req.user!.sub)).select("name");
      if (!user) {
        return res
          .status(401)
          .json({ success: false, message: "User account not found" });
      }

      const verifiedPurchase = await hasDeliveredPurchase(
        String(req.user!.sub),
        productDocId
      );

      let review: unknown;
      try {
        review = await Review.create({
          product: productDocId,
          user: String(req.user!.sub),
          authorName: String((user as { name: unknown }).name),
          verifiedPurchase,
          ...parsed.values,
        });
      } catch (err) {
        const e = err as { code?: number; name?: string; message?: string };
        if (e && e.code === 11000) {
          return res.status(409).json({
            success: false,
            message:
              "You have already reviewed this product. Edit your review instead.",
          });
        }
        if (e && e.name === "ValidationError") {
          return res.status(400).json({ success: false, message: e.message });
        }
        throw err;
      }

      const summary = await summarize(productDocId);
      await syncProductRating(productDocId, summary);

      return res.status(201).json({
        success: true,
        data: {
          ...summary,
          review: serializeReview(review, String(req.user!.sub)),
        },
      });
    } catch {
      return res
        .status(500)
        .json({ success: false, message: "Failed to submit review" });
    }
  }
);

// PUT /api/products/:productId/reviews/:reviewId - owner-only edit.
router.put(
  "/products/:productId/reviews/:reviewId",
  authRequired,
  async (req: Request, res: Response) => {
    const { productId, reviewId } = req.params;
    if (!isValidObjectId(productId) || !isValidObjectId(reviewId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product or review id" });
    }

    const parsed = validateReviewPayload(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: parsed.message });
    }

    try {
      const found = await Review.findOne({
        _id: reviewId,
        product: productId,
      });
      if (!found) {
        return res
          .status(404)
          .json({ success: false, message: "Review not found" });
      }
      const review = found as unknown as ReviewDoc;
      if (String(review.user) !== String(String(req.user!.sub))) {
        return res.status(403).json({
          success: false,
          message: "You can only edit your own review",
        });
      }

      review.rating = parsed.values.rating;
      review.title = parsed.values.title;
      review.body = parsed.values.body;
      review.sizePurchased = parsed.values.sizePurchased;
      await review.save();

      const summary = await summarize(productId);
      await syncProductRating(productId, summary);

      return res.json({
        success: true,
        data: {
          ...summary,
          review: serializeReview(review, String(req.user!.sub)),
        },
      });
    } catch {
      return res
        .status(500)
        .json({ success: false, message: "Failed to update review" });
    }
  }
);

// DELETE /api/products/:productId/reviews/:reviewId - owner-only delete.
router.delete(
  "/products/:productId/reviews/:reviewId",
  authRequired,
  async (req: Request, res: Response) => {
    const { productId, reviewId } = req.params;
    if (!isValidObjectId(productId) || !isValidObjectId(reviewId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product or review id" });
    }

    try {
      const found = await Review.findOne({
        _id: reviewId,
        product: productId,
      }).select("_id user");
      if (!found) {
        return res
          .status(404)
          .json({ success: false, message: "Review not found" });
      }
      const review = found as unknown as ReviewDoc;
      if (String(review.user) !== String(String(req.user!.sub))) {
        return res.status(403).json({
          success: false,
          message: "You can only delete your own review",
        });
      }

      await review.deleteOne();
      const summary = await summarize(productId);
      await syncProductRating(productId, summary);

      return res.json({
        success: true,
        data: {
          ...summary,
          reviewId: String(reviewId),
        },
      });
    } catch {
      return res
        .status(500)
        .json({ success: false, message: "Failed to delete review" });
    }
  }
);

// GET /api/reviews - admin moderation list (most recent first).
router.get("/reviews", requireAdmin, async (req: Request, res: Response) => {
  const query = req.query as Record<string, unknown>;
  const page = clampInt(query.page, 1, 1, 100000);
  const limit = clampInt(query.limit, 100, 1, ADMIN_LIMIT_MAX);
  const filter: Record<string, unknown> = {};
  if (typeof query.productId === "string" && isValidObjectId(query.productId)) {
    filter.product = query.productId;
  }

  try {
    const [total, docs] = await Promise.all([
      Review.countDocuments(filter),
      Review.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("product", "name"),
    ]);

    return res.json({
      success: true,
      count: (docs as unknown[]).length,
      total,
      data: (docs as unknown[]).map(serializeAdminReview),
    });
  } catch {
    return res
      .status(500)
      .json({ success: false, message: "Failed to load reviews" });
  }
});

// DELETE /api/reviews/:reviewId - admin moderation delete for any review.
router.delete("/reviews/:reviewId", requireAdmin, async (req: Request, res: Response) => {
  const reviewId = req.params.reviewId;
  if (!isValidObjectId(reviewId)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid review id" });
  }

  try {
    const found = await Review.findById(reviewId).select("_id product");
    if (!found) {
      return res
        .status(404)
        .json({ success: false, message: "Review not found" });
    }
    const review = found as unknown as ReviewDoc;

    const productId = String(review.product);
    await review.deleteOne();
    const summary = await summarize(productId);
    await syncProductRating(productId, summary);

    return res.json({
      success: true,
      data: { reviewId, productId, ...summary },
    });
  } catch {
    return res
      .status(500)
      .json({ success: false, message: "Failed to delete review" });
  }
});

export = router;
