import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product = require("../models/Product");
import Wishlist = require("../models/Wishlist");
import { authRequired } from "../middleware/auth";

const router = Router();

router.use(authRequired);

interface WishlistData {
  id: string | null;
  productIds: string[];
  items: Array<{ productId: string }>;
  count: number;
}

function isValidObjectId(value: unknown): boolean {
  return mongoose.Types.ObjectId.isValid(value as string);
}

async function buildWishlistData(userId: string): Promise<{ data: WishlistData }> {
  const found = await Wishlist.findOne({ user: userId }).populate("productIds");

  if (!found) {
    return { data: { id: null, productIds: [], items: [], count: 0 } };
  }

  const wishlist = found as unknown as {
    _id: unknown;
    productIds: Array<{ _id?: unknown; isActive?: boolean } | null>;
    save: () => Promise<unknown>;
  };

  const productIds: string[] = [];

  for (const product of wishlist.productIds) {
    if (!product || !product._id || product.isActive === false) continue;
    productIds.push(String(product._id));
  }

  if (productIds.length !== wishlist.productIds.length) {
    wishlist.productIds = productIds as unknown as Array<{ _id?: unknown; isActive?: boolean }>;
    await wishlist.save();
  }

  return {
    data: {
      id: String(wishlist._id),
      productIds,
      items: productIds.map((productId) => ({ productId })),
      count: productIds.length,
    },
  };
}

// GET /api/wishlist - the signed-in customer's saved products.
router.get("/", async (req: Request, res: Response) => {
  try {
    const { data } = await buildWishlistData(String(req.user!.sub));
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch wishlist" });
  }
});

// POST /api/wishlist/items - save a product. Idempotent: saving an already
// saved product returns the existing wishlist unchanged.
router.post("/items", async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const productId = body.productId;

  if (typeof productId !== "string" || !isValidObjectId(productId)) {
    return res.status(400).json({ success: false, message: "Invalid productId" });
  }

  try {
    const product = await Product.findById(productId).select("_id isActive");
    if (!product || !(product as { isActive?: boolean }).isActive) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const existing = await Wishlist.findOne({ user: String(req.user!.sub) }).select("productIds");
    const alreadySaved = Boolean(
      existing &&
        (existing as { productIds: unknown[] }).productIds.some(
          (id) => String(id) === productId
        )
    );

    if (!alreadySaved) {
      try {
        await Wishlist.findOneAndUpdate(
          { user: String(req.user!.sub) },
          { $addToSet: { productIds: productId } },
          { upsert: true, setDefaultsOnInsert: true }
        );
      } catch (err) {
        if ((err as { code?: number })?.code !== 11000) throw err;
        await Wishlist.findOneAndUpdate(
          { user: String(req.user!.sub) },
          { $addToSet: { productIds: productId } }
        );
      }
    }

    const { data } = await buildWishlistData(String(req.user!.sub));
    return res.status(alreadySaved ? 200 : 201).json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to save product" });
  }
});

// DELETE /api/wishlist/items/:productId - remove a product. Idempotent.
router.delete("/items/:productId", async (req: Request, res: Response) => {
  const productId = req.params.productId;

  if (!isValidObjectId(productId)) {
    return res.status(400).json({ success: false, message: "Invalid productId" });
  }

  try {
    await Wishlist.findOneAndUpdate(
      { user: String(req.user!.sub) },
      { $pull: { productIds: productId } }
    );

    const { data } = await buildWishlistData(String(req.user!.sub));
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to remove product" });
  }
});

export = router;
