import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product = require("../models/Product");
import Cart = require("../models/Cart");
import { authRequired } from "../middleware/auth";

const router = Router();

router.use(authRequired);

const SIZE_MAX = 40;

interface CartLineItem {
  productId: unknown;
  name: string;
  price: number;
  qty: number;
  size: string;
  lineTotal: number;
  isActive: boolean;
}

interface CartData {
  id: unknown;
  items: CartLineItem[];
  count: number;
  total: number;
}

function isValidObjectId(value: unknown): boolean {
  return mongoose.Types.ObjectId.isValid(value as string);
}

function validateQty(qty: unknown): qty is number {
  return Number.isInteger(qty) && (qty as number) > 0;
}

type NormalizeSizeResult = { size?: string; error?: string };

function normalizeSize(value: unknown): NormalizeSizeResult {
  if (value === undefined || value === null) return { size: undefined };
  if (typeof value !== "string") {
    return { error: "size must be a string" };
  }
  const size = value.trim();
  if (size.length > SIZE_MAX) {
    return { error: `size must be at most ${SIZE_MAX} characters` };
  }
  return { size };
}

// Fetches the user's cart with fresh product data and recomputes prices and
// the total from the current database state. Client input is never trusted
// for prices. Product documents hard-deleted outside the API are removed.
async function buildCartData(userId: string): Promise<{ cart: unknown; data: CartData }> {
  const cart = await Cart.findOne({ user: userId }).populate("items.productId");

  if (!cart) {
    return { cart: null, data: { id: null, items: [], count: 0, total: 0 } };
  }

  const items: CartLineItem[] = [];
  const removedIds: unknown[] = [];
  let total = 0;

  for (const rawItem of cart.items) {
    const item = rawItem as { productId: unknown; qty: number; size?: string };
    const product = item.productId as {
      _id?: unknown;
      name?: string;
      price?: number;
      isActive?: boolean;
    } | null;
    if (!product || !product._id) {
      removedIds.push(item.productId);
      continue;
    }
    const lineTotal = (product.price as number) * item.qty;
    total += lineTotal;
    items.push({
      productId: product._id,
      name: (product.name as string) ?? "",
      price: (product.price as number) ?? 0,
      qty: item.qty,
      size: item.size || "",
      lineTotal,
      isActive: (product.isActive as boolean) ?? false,
    });
  }

  if (removedIds.length > 0) {
    cart.items = cart.items.filter((raw: unknown) => {
      const i = raw as { productId: unknown };
      return !removedIds.includes(String(i.productId));
    }) as unknown as typeof cart.items;
    await cart.save();
  }

  return {
    cart,
    data: {
      id: cart._id,
      items,
      count: items.length,
      total,
    },
  };
}

// POST /api/cart/items - add an item. Only active products with sufficient
// stock are accepted; duplicates are rejected so quantity changes go through
// PUT. qty, price and size validation come from the server/database, never
// from client-supplied totals.
router.post("/items", async (req: Request, res: Response) => {
  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const productId = body.productId;
  const qty = body.qty;
  const normalized = normalizeSize(body.size);
  if (normalized.error) {
    return res.status(400).json({ success: false, message: normalized.error });
  }

  if (!productId || !validateQty(qty)) {
    return res.status(400).json({
      success: false,
      message: "productId and a positive integer qty are required",
    });
  }
  if (!isValidObjectId(productId)) {
    return res.status(400).json({ success: false, message: "Invalid productId" });
  }

  try {
    const product = await Product.findById(productId as string).select("_id price stock isActive sizes");
    if (!product || !product.isActive) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    if (product.stock < qty) {
      return res.status(409).json({ success: false, message: "Insufficient stock" });
    }
    if (
      normalized.size &&
      Array.isArray(product.sizes) &&
      product.sizes.length > 0 &&
      !product.sizes.includes(normalized.size)
    ) {
      return res.status(400).json({ success: false, message: "Invalid size" });
    }

    let cart = await Cart.findOne({ user: req.user!.sub });
    if (!cart) {
      try {
        cart = await Cart.create({ user: req.user!.sub });
      } catch (err) {
        if ((err as { code?: number })?.code === 11000) {
          cart = await Cart.findOne({ user: req.user!.sub });
        }
        if (!cart) throw err;
      }
    }

    const item: { productId: unknown; qty: unknown; size?: string } = { productId, qty };
    if (normalized.size) item.size = normalized.size;

    // Atomic conditional push: only matches when the product is not already
    // in the cart, so concurrent duplicate adds cannot slip through.
    const updated = await (Cart as unknown as {
      findOneAndUpdate: (...args: unknown[]) => Promise<unknown>;
    }).findOneAndUpdate(
      { _id: cart!._id, "items.productId": mongoose.trusted({ $ne: productId }) },
      { $push: { items: item } },
      { new: true }
    );

    if (!updated) {
      return res.status(409).json({ success: false, message: "Product is already in cart" });
    }

    const data = (await buildCartData(req.user!.sub)).data;
    return res.status(201).json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to add item to cart" });
  }
});

// GET /api/cart - current cart with prices recalculated from the database.
router.get("/", async (req: Request, res: Response) => {
  try {
    const { data } = await buildCartData(req.user!.sub);
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch cart" });
  }
});

// PUT /api/cart/items/:productId - set quantity (and optionally size) for an
// existing cart item. Active-with-stock rules are rechecked.
router.put("/items/:productId", async (req: Request, res: Response) => {
  const { productId } = req.params;
  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const qty = body.qty;
  const normalized = normalizeSize(body.size);

  if (!isValidObjectId(productId)) {
    return res.status(400).json({ success: false, message: "Invalid productId" });
  }
  if (!validateQty(qty)) {
    return res.status(400).json({ success: false, message: "qty must be a positive integer" });
  }
  if (normalized.error) {
    return res.status(400).json({ success: false, message: normalized.error });
  }

  try {
    const product = await Product.findById(productId).select("_id stock isActive");
    if (!product || !product.isActive) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    if (product.stock < qty) {
      return res.status(409).json({ success: false, message: "Insufficient stock" });
    }

    const update: Record<string, unknown> = { "items.$.qty": qty };
    if (normalized.size !== undefined) update["items.$.size"] = normalized.size;

    const updated = await Cart.findOneAndUpdate(
      { user: req.user!.sub, "items.productId": productId },
      { $set: update },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: "Product not found in cart" });
    }

    const data = (await buildCartData(req.user!.sub)).data;
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to update cart item" });
  }
});

// DELETE /api/cart/items/:productId - remove one item. 404 when the item is
// not in the cart (or no cart exists).
router.delete("/items/:productId", async (req: Request, res: Response) => {
  const { productId } = req.params;

  if (!isValidObjectId(productId)) {
    return res.status(400).json({ success: false, message: "Invalid productId" });
  }

  try {
    const cart = await Cart.findOne({ user: req.user!.sub }).select("items");
    if (!cart || !cart.items.some((raw: unknown) => {
      const i = raw as { productId: unknown };
      return String(i.productId) === productId;
    })) {
      return res.status(404).json({ success: false, message: "Product not found in cart" });
    }

    await Cart.updateOne(
      { _id: cart._id },
      { $pull: { items: { productId } } }
    );

    const data = (await buildCartData(req.user!.sub)).data;
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to remove cart item" });
  }
});

// DELETE /api/cart - clear all items. Idempotent.
router.delete("/", async (req: Request, res: Response) => {
  try {
    await Cart.findOneAndUpdate(
      { user: req.user!.sub },
      { $set: { items: [] } },
      { upsert: true, new: true }
    );
    const data = (await buildCartData(req.user!.sub)).data;
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to clear cart" });
  }
});

export = router;
