import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import type { ClientSession } from "mongoose";
import Product = require("../models/Product");
import Setting = require("../models/Setting");
import StockMovement = require("../models/StockMovement");
import { requireAdmin } from "../middleware/auth";
import { displaySku } from "../utils/sku";

const router = Router();

const DEFAULT_LOW_STOCK_THRESHOLD = 10;
const MAX_LOW_STOCK_THRESHOLD = 100000;
const MAX_STOCK = 10000000;
const MAX_MOVEMENT_REASON = 200;
const MAX_MOVEMENT_NOTE = 500;
const STATUS_FILTERS = ["in_stock", "low_stock", "out_of_stock"];
const SORT_FIELDS = {
  name: "name",
  sku: "sku",
  category: "category",
  stock: "stock",
  price: "price",
  updatedAt: "updatedAt",
  createdAt: "createdAt",
} as const;
type SortField = keyof typeof SORT_FIELDS;

const MOVEMENT_TYPES = ["adjustment", "order", "cancellation", "product_update", "initial"];
const ADJUST_MODES = ["add", "remove", "set"] as const;
type AdjustMode = (typeof ADJUST_MODES)[number];

let stockMovementsReady: Promise<void> | null = null;
function ensureStockMovementsCollection(): Promise<void> {
  if (!stockMovementsReady) {
    stockMovementsReady = (async () => {
      await StockMovement.createCollection().catch(() => {});
      await StockMovement.init().catch(() => {});
    })();
  }
  return stockMovementsReady;
}

type CodedError = Error & { code?: string; status?: number };

function codedError(message: string, code: string, status: number): CodedError {
  const err = new Error(message) as CodedError;
  err.code = code;
  err.status = status;
  return err;
}

function isTransactionNotSupportedError(err: unknown): boolean {
  const e = err as { message?: unknown; code?: unknown } | null;
  const msg = e && typeof e.message === "string" ? e.message : "";
  return (
    msg.includes("Transaction numbers are only allowed on a replica set") ||
    msg.includes("replica set") ||
    e?.code === 20
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateThreshold(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_LOW_STOCK_THRESHOLD
  ) {
    return null;
  }
  return value;
}

function normalizeStock(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function stockStatus(stock: number, threshold: number): string {
  if (stock <= 0) return "out_of_stock";
  if (stock < threshold) return "low_stock";
  return "in_stock";
}

function statusFilter(status: string, threshold: number): Record<string, unknown> {
  if (status === "out_of_stock") {
    return { stock: mongoose.trusted({ $lte: 0 }) };
  }
  if (status === "low_stock") {
    return threshold > 0
      ? { stock: mongoose.trusted({ $gt: 0, $lt: threshold }) }
      : { _id: null };
  }
  return threshold > 0
    ? { stock: mongoose.trusted({ $gte: threshold }) }
    : { stock: mongoose.trusted({ $gt: 0 }) };
}

async function getInventorySettings(): Promise<{ lowStockThreshold: number }> {
  const settings = await Setting.findById("checkout");
  const s = settings as
    | { inventory?: { lowStockThreshold?: unknown } }
    | null;
  const threshold = s && s.inventory ? validateThreshold(s.inventory.lowStockThreshold) : null;
  return {
    lowStockThreshold: threshold ?? DEFAULT_LOW_STOCK_THRESHOLD,
  };
}

function decorateProduct(
  product: Record<string, unknown>,
  threshold: number
): Record<string, unknown> {
  const stock = normalizeStock(product.stock);
  return {
    ...product,
    sku: displaySku(product.sku, product._id),
    stock,
    stockStatus: stockStatus(stock, threshold),
  };
}

function readStringQuery(
  value: unknown,
  field: string,
  maxLength: number
): { value?: string; error?: string } {
  if (value === undefined) return { value: "" };
  if (typeof value !== "string" || value.trim().length > maxLength) {
    return { error: `Invalid ${field} filter` };
  }
  return { value: value.trim() };
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

router.get("/settings", requireAdmin, async (_req: Request, res: Response) => {
  try {
    const settings = await getInventorySettings();
    return res.json({ success: true, data: settings });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to load inventory settings",
    });
  }
});

router.put("/settings", requireAdmin, async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({
      success: false,
      message: "Request body must be a JSON object",
    });
  }
  for (const key of Object.keys(body)) {
    if (key !== "lowStockThreshold") {
      return res.status(400).json({
        success: false,
        message: `Unknown field: ${key}`,
      });
    }
  }
  const threshold = validateThreshold(body.lowStockThreshold);
  if (threshold === null) {
    return res.status(400).json({
      success: false,
      message: `lowStockThreshold must be a whole number between 0 and ${MAX_LOW_STOCK_THRESHOLD}`,
    });
  }
  try {
    const saved = await Setting.findOneAndUpdate(
      { _id: "checkout" },
      { $set: { "inventory.lowStockThreshold": threshold } },
      { returnDocument: "after", upsert: true, setDefaultsOnInsert: true }
    );
    const s = saved as { inventory?: { lowStockThreshold?: number } } | null;
    return res.json({
      success: true,
      data: { lowStockThreshold: s?.inventory?.lowStockThreshold },
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to update inventory settings",
    });
  }
});

// ---------------------------------------------------------------------------
// GET /api/inventory/movements — paginated stock movement history
// ---------------------------------------------------------------------------
async function respondWithMovements(
  req: Request,
  res: Response,
  forcedProductId?: string
): Promise<Response> {
  const query = req.query as Record<string, unknown>;

  let productId = forcedProductId;
  if (productId === undefined && query.productId !== undefined) {
    if (
      typeof query.productId !== "string" ||
      !mongoose.Types.ObjectId.isValid(query.productId)
    ) {
      return res.status(400).json({ success: false, message: "Invalid productId filter" });
    }
    productId = query.productId;
  }
  if (productId !== undefined && !mongoose.Types.ObjectId.isValid(productId)) {
    return res.status(400).json({ success: false, message: "Invalid product filter" });
  }

  if (
    query.type !== undefined &&
    (typeof query.type !== "string" || !MOVEMENT_TYPES.includes(query.type))
  ) {
    return res.status(400).json({ success: false, message: "Invalid movement type filter" });
  }

  let page = 1;
  let limit = 20;
  if (query.page !== undefined) {
    const parsed = parsePositiveInt(query.page);
    if (parsed === null) {
      return res.status(400).json({ success: false, message: "Invalid pagination" });
    }
    page = parsed;
  }
  if (query.limit !== undefined) {
    const parsed = parsePositiveInt(query.limit);
    if (parsed === null || parsed > 100) {
      return res.status(400).json({ success: false, message: "Invalid pagination" });
    }
    limit = parsed;
  }

  const filter: Record<string, unknown> = {};
  if (productId) filter.product = productId;
  if (typeof query.type === "string") filter.type = query.type;

  try {
    const [movements, total] = await Promise.all([
      StockMovement.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("product", "name sku images category stock")
        .populate("by", "name")
        .lean(),
      StockMovement.countDocuments(filter),
    ]);

    const items = (movements as unknown as Array<Record<string, unknown>>).map(
      (movement) => {
        const product = movement.product as Record<string, unknown> | null;
        return {
          ...movement,
          product:
            product && typeof product === "object"
              ? { ...product, sku: displaySku(product.sku, product._id) }
              : null,
        };
      }
    );

    return res.json({
      success: true,
      count: items.length,
      total,
      page,
      limit,
      data: {
        items,
        total,
        page,
        limit,
        totalPages: total > 0 ? Math.ceil(total / limit) : 0,
      },
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to load stock movements",
    });
  }
}

router.get("/movements", requireAdmin, async (req: Request, res: Response) => {
  return respondWithMovements(req, res);
});

router.get(
  "/:productId/movements",
  requireAdmin,
  async (req: Request, res: Response) => {
    return respondWithMovements(req, res, String(req.params.productId ?? ""));
  }
);

// ---------------------------------------------------------------------------
// GET /api/inventory — paginated, searchable, sortable stock list
// ---------------------------------------------------------------------------
router.get("/", requireAdmin, async (req: Request, res: Response) => {
  const query = req.query as Record<string, unknown>;
  const q = readStringQuery(query.q, "search", 100);
  if (q.error) {
    return res.status(400).json({ success: false, message: q.error });
  }
  const category = readStringQuery(query.category, "category", 100);
  if (category.error) {
    return res.status(400).json({ success: false, message: category.error });
  }
  if (
    query.status !== undefined &&
    (typeof query.status !== "string" || !STATUS_FILTERS.includes(query.status))
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid status filter",
    });
  }

  let sortField: SortField = "stock";
  let sortOrder: 1 | -1 = 1;
  if (query.sort !== undefined) {
    if (typeof query.sort !== "string" || !(query.sort in SORT_FIELDS)) {
      return res.status(400).json({ success: false, message: "Invalid sort field" });
    }
    sortField = query.sort as SortField;
  }
  if (query.order !== undefined) {
    if (query.order !== "asc" && query.order !== "desc") {
      return res.status(400).json({ success: false, message: "Invalid sort order" });
    }
    sortOrder = query.order === "desc" ? -1 : 1;
  }

  const paginated = query.page !== undefined || query.limit !== undefined;
  let page = 1;
  let limit = 20;
  if (query.page !== undefined) {
    const parsed = parsePositiveInt(query.page);
    if (parsed === null) {
      return res.status(400).json({ success: false, message: "Invalid pagination" });
    }
    page = parsed;
  }
  if (query.limit !== undefined) {
    const parsed = parsePositiveInt(query.limit);
    if (parsed === null || parsed > 100) {
      return res.status(400).json({ success: false, message: "Invalid pagination" });
    }
    limit = parsed;
  }

  try {
    const settings = await getInventorySettings();
    const threshold = settings.lowStockThreshold;
    const filter: Record<string, unknown> = {};

    if (q.value) {
      const rx = new RegExp(escapeRegex(q.value), "i");
      filter.$or = [{ name: rx }, { category: rx }, { sku: rx }];
    }
    if (category.value) {
      filter.category = new RegExp(`^${escapeRegex(category.value)}$`, "i");
    }
    if (query.status) {
      Object.assign(filter, statusFilter(query.status as string, threshold));
    }

    const sort: Record<string, 1 | -1> = { [SORT_FIELDS[sortField]]: sortOrder };
    if (sortField !== "name") sort.name = 1;

    const productsQuery = Product.find(filter).sort(sort);
    if (paginated) {
      productsQuery.skip((page - 1) * limit).limit(limit);
    }

    const [
      products,
      filteredTotal,
      totalProducts,
      lowStockProducts,
      outOfStockProducts,
      categories,
    ] = await Promise.all([
      productsQuery.lean(),
      Product.countDocuments(filter),
      Product.countDocuments({}),
      Product.countDocuments(
        threshold > 0
          ? { stock: mongoose.trusted({ $gt: 0, $lt: threshold }) }
          : { _id: null }
      ),
      Product.countDocuments({ stock: mongoose.trusted({ $lte: 0 }) }),
      Product.distinct("category"),
    ]);

    const items = (products as unknown as Array<Record<string, unknown>>).map(
      (product) => decorateProduct(product, threshold)
    );

    return res.json({
      success: true,
      count: items.length,
      data: {
        items,
        categories: (categories as unknown[])
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .sort((a, b) => a.localeCompare(b)),
        summary: {
          totalProducts,
          lowStockProducts,
          outOfStockProducts,
          lowStockThreshold: threshold,
        },
        pagination: {
          page: paginated ? page : 1,
          limit: paginated ? limit : items.length,
          total: filteredTotal,
          totalPages: paginated
            ? filteredTotal > 0
              ? Math.ceil(filteredTotal / limit)
              : 0
            : items.length > 0
              ? 1
              : 0,
        },
      },
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to load inventory",
    });
  }
});

// ---------------------------------------------------------------------------
// POST /api/inventory/:productId/adjust — add / remove / set stock with reason
// ---------------------------------------------------------------------------
function readAdjustmentBody(
  body: unknown
): { mode: AdjustMode; quantity: number; reason: string; note: string } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["mode", "quantity", "reason", "note"].includes(key)) {
      return { error: `Unknown field: ${key}` };
    }
  }

  const mode = obj.mode;
  if (typeof mode !== "string" || !(ADJUST_MODES as readonly string[]).includes(mode)) {
    return { error: "mode must be 'add', 'remove' or 'set'" };
  }
  if (
    typeof obj.quantity !== "number" ||
    !Number.isInteger(obj.quantity) ||
    obj.quantity < 0 ||
    obj.quantity > MAX_STOCK
  ) {
    return {
      error: `quantity must be a whole number between 0 and ${MAX_STOCK}`,
    };
  }
  if ((mode === "add" || mode === "remove") && obj.quantity < 1) {
    return { error: "quantity must be at least 1 for add or remove" };
  }
  if (typeof obj.reason !== "string") {
    return { error: "reason is required" };
  }
  const reason = obj.reason.trim();
  if (reason.length === 0 || reason.length > MAX_MOVEMENT_REASON) {
    return {
      error: `reason must be between 1 and ${MAX_MOVEMENT_REASON} characters`,
    };
  }
  let note = "";
  if (obj.note !== undefined && obj.note !== null) {
    if (typeof obj.note !== "string" || obj.note.length > MAX_MOVEMENT_NOTE) {
      return {
        error: `note must be at most ${MAX_MOVEMENT_NOTE} characters`,
      };
    }
    note = obj.note.trim();
  }

  return { mode: mode as AdjustMode, quantity: obj.quantity, reason, note };
}

async function revertStockChange(
  productId: unknown,
  mode: AdjustMode,
  previousStock: number,
  delta: number
): Promise<void> {
  try {
    if (mode === "set") {
      await Product.updateOne({ _id: productId }, { $set: { stock: previousStock } });
    } else {
      await Product.updateOne({ _id: productId }, { $inc: { stock: -delta } });
    }
  } catch {
    void 0;
  }
}

router.post(
  "/:productId/adjust",
  requireAdmin,
  async (req: Request, res: Response) => {
    const productId = String(req.params.productId ?? "");
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: "Invalid product id" });
    }
    const parsed = readAdjustmentBody(req.body);
    if ("error" in parsed) {
      return res.status(400).json({ success: false, message: parsed.error });
    }
    const { mode, quantity, reason, note } = parsed;

    await ensureStockMovementsCollection();

    let session: ClientSession | null = null;
    try {
      session = await mongoose.startSession();
    } catch {
      session = null;
    }

    const runAdjustment = async (
      activeSession: ClientSession | null
    ): Promise<{ product: Record<string, unknown>; movement: Record<string, unknown> }> => {
      const options = activeSession ? { session: activeSession } : {};

      let filter: Record<string, unknown> = { _id: productId };
      let update: Record<string, unknown>;
      let delta: number;
      if (mode === "add") {
        filter = {
          _id: productId,
          stock: mongoose.trusted({ $lte: MAX_STOCK - quantity }),
        };
        update = { $inc: { stock: quantity } };
        delta = quantity;
      } else if (mode === "remove") {
        filter = { _id: productId, stock: mongoose.trusted({ $gte: quantity }) };
        update = { $inc: { stock: -quantity } };
        delta = -quantity;
      } else {
        update = { $set: { stock: quantity } };
        delta = 0; // recomputed from the actual previous stock below
      }

      const before = await Product.findOneAndUpdate(filter, update, {
        new: false,
        runValidators: true,
        ...options,
      });
      if (!before) {
        const exists = await Product.findById(productId).session(activeSession);
        if (!exists) {
          throw codedError("Product not found", "PRODUCT_NOT_FOUND", 404);
        }
        const available = normalizeStock((exists as { stock?: unknown }).stock);
        if (mode === "remove") {
          throw codedError(
            `Only ${available.toLocaleString("en-IN")} unit(s) available to remove`,
            "INSUFFICIENT_STOCK",
            409
          );
        }
        if (mode === "add") {
          throw codedError(
            `Adding ${quantity.toLocaleString("en-IN")} unit(s) would exceed the maximum stock of ${MAX_STOCK.toLocaleString("en-IN")}`,
            "STOCK_LIMIT",
            409
          );
        }
        throw codedError(
          "Stock could not be updated, please retry",
          "STOCK_CONFLICT",
          409
        );
      }

      const previousStock = normalizeStock((before as { stock?: unknown }).stock);
      const appliedDelta = mode === "set" ? quantity - previousStock : delta;
      if (appliedDelta === 0) {
        throw codedError(
          `Stock is already ${previousStock.toLocaleString("en-IN")}`,
          "NO_CHANGE",
          409
        );
      }
      const newStock = mode === "set" ? quantity : previousStock + appliedDelta;

      const movementFields = {
        product: String(before._id),
        type: "adjustment" as const,
        mode,
        quantity,
        delta: appliedDelta,
        previousStock,
        newStock,
        reason,
        note,
        by: req.user?.sub ?? null,
      };

      let movement: Record<string, unknown>;
      try {
        const created = await StockMovement.create(
          [movementFields],
          activeSession ? { session: activeSession } : {}
        );
        const doc = created[0];
        movement = doc
          ? (doc.toObject() as unknown as Record<string, unknown>)
          : (movementFields as unknown as Record<string, unknown>);
      } catch (err) {
        if (!activeSession) {
          await revertStockChange(before._id, mode, previousStock, appliedDelta);
        }
        throw err;
      }

      const updated = await Product.findById(productId).session(activeSession);
      if (!updated) {
        throw codedError("Product not found", "PRODUCT_NOT_FOUND", 404);
      }

      return {
        product: (updated as unknown as { toObject: () => Record<string, unknown> }).toObject(),
        movement,
      };
    };

    const sendResult = async (
      result: { product: Record<string, unknown>; movement: Record<string, unknown> }
    ) => {
      const settings = await getInventorySettings();
      return res.json({
        success: true,
        data: {
          product: decorateProduct(result.product, settings.lowStockThreshold),
          movement: result.movement,
        },
      });
    };

    const runFallback = async () => runAdjustment(null);

    try {
      if (session) {
        try {
          let result: { product: Record<string, unknown>; movement: Record<string, unknown> } | null =
            null;
          await (session as ClientSession).withTransaction(async () => {
            result = await runAdjustment(session);
          });
          if (!result) {
            return res.status(500).json({
              success: false,
              message: "Failed to adjust stock",
            });
          }
          return await sendResult(result);
        } catch (err) {
          if (isTransactionNotSupportedError(err)) {
            return await sendResult(await runFallback());
          }
          throw err;
        } finally {
          try {
            await (session as ClientSession).endSession();
          } catch {
            void 0;
          }
        }
      }
      return await sendResult(await runFallback());
    } catch (err) {
      try {
        if (session) await (session as ClientSession).endSession();
      } catch {
        void 0;
      }
      const e = err as CodedError;
      const status = typeof e.status === "number" ? e.status : 500;
      return res.status(status).json({
        success: false,
        message:
          typeof e.status === "number" && e.message
            ? e.message
            : "Failed to adjust stock",
      });
    }
  }
);

export = router;
