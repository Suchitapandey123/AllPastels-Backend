const express = require("express");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Cart = require("../models/Cart");
const { authRequired } = require("../middleware/auth");

const router = express.Router();

router.use(authRequired);

const SIZE_MAX = 40;

function isValidObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value);
}

function validateQty(qty) {
  return Number.isInteger(qty) && qty > 0;
}

function normalizeSize(value) {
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
async function buildCartData(userId) {
  const cart = await Cart.findOne({ user: userId }).populate("items.productId");

  if (!cart) {
    return { cart: null, data: { id: null, items: [], count: 0, total: 0 } };
  }

  const items = [];
  const removedIds = [];
  let total = 0;

  for (const item of cart.items) {
    const product = item.productId;
    if (!product || !product._id) {
      removedIds.push(item.productId);
      continue;
    }
    const lineTotal = product.price * item.qty;
    total += lineTotal;
    items.push({
      productId: product._id,
      name: product.name,
      price: product.price,
      qty: item.qty,
      size: item.size || "",
      lineTotal,
      isActive: product.isActive,
    });
  }

  if (removedIds.length > 0) {
    cart.items = cart.items.filter((i) => !removedIds.includes(String(i.productId)));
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
router.post("/items", async (req, res) => {
  const { productId, qty } = req.body || {};
  const normalized = normalizeSize(req.body ? req.body.size : undefined);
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
    const product = await Product.findById(productId).select("_id price stock isActive sizes");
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

    let cart = await Cart.findOne({ user: req.user.sub });
    if (!cart) {
      try {
        cart = await Cart.create({ user: req.user.sub });
      } catch (err) {
        if (err.code === 11000) {
          cart = await Cart.findOne({ user: req.user.sub });
        }
        if (!cart) throw err;
      }
    }

    const item = { productId, qty };
    if (normalized.size) item.size = normalized.size;

    // Atomic conditional push: only matches when the product is not already
    // in the cart, so concurrent duplicate adds cannot slip through.
    const updated = await Cart.findOneAndUpdate(
      { _id: cart._id, "items.productId": { $ne: productId } },
      { $push: { items: item } },
      { new: true }
    );

    if (!updated) {
      return res.status(409).json({ success: false, message: "Product is already in cart" });
    }

    const data = (await buildCartData(req.user.sub)).data;
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to add item to cart" });
  }
});

// GET /api/cart - current cart with prices recalculated from the database.
router.get("/", async (req, res) => {
  try {
    const { data } = await buildCartData(req.user.sub);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch cart" });
  }
});

// PUT /api/cart/items/:productId - set quantity (and optionally size) for an
// existing cart item. Active-with-stock rules are rechecked.
router.put("/items/:productId", async (req, res) => {
  const { productId } = req.params;
  const { qty } = req.body || {};
  const normalized = normalizeSize(req.body ? req.body.size : undefined);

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

    const update = { "items.$.qty": qty };
    if (normalized.size !== undefined) update["items.$.size"] = normalized.size;

    const updated = await Cart.findOneAndUpdate(
      { user: req.user.sub, "items.productId": productId },
      { $set: update },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: "Product not found in cart" });
    }

    const data = (await buildCartData(req.user.sub)).data;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to update cart item" });
  }
});

// DELETE /api/cart/items/:productId - remove one item. 404 when the item is
// not in the cart (or no cart exists).
router.delete("/items/:productId", async (req, res) => {
  const { productId } = req.params;

  if (!isValidObjectId(productId)) {
    return res.status(400).json({ success: false, message: "Invalid productId" });
  }

  try {
    const cart = await Cart.findOne({ user: req.user.sub }).select("items");
    if (!cart || !cart.items.some((i) => String(i.productId) === productId)) {
      return res.status(404).json({ success: false, message: "Product not found in cart" });
    }

    await Cart.updateOne(
      { _id: cart._id },
      { $pull: { items: { productId } } }
    );

    const data = (await buildCartData(req.user.sub)).data;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to remove cart item" });
  }
});

// DELETE /api/cart - clear all items. Idempotent.
router.delete("/", async (req, res) => {
  try {
    await Cart.findOneAndUpdate(
      { user: req.user.sub },
      { $set: { items: [] } },
      { upsert: true, new: true }
    );
    const data = (await buildCartData(req.user.sub)).data;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to clear cart" });
  }
});

module.exports = router;
