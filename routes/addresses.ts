import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import Address = require("../models/Address");
import Order = require("../models/Order");
import { authRequired } from "../middleware/auth";
import { validateAddressBookAddress } from "../utils/addressValidation";

const router = Router();

// An address cannot be removed while an order that is still being processed
// references it. Order snapshots are independent copies, but blocking the
// delete keeps the customer's intent unambiguous until fulfilment finishes.
const ACTIVE_ORDER_STATUSES = ["placed", "confirmed", "processing"] as const;

router.use(authRequired);

interface AddressDoc {
  _id: unknown;
  label?: string;
  fullName: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  isDefault?: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
  deleteOne: () => Promise<unknown>;
  save: () => Promise<unknown>;
}

function serialize(address: unknown) {
  const a = address as AddressDoc;
  return {
    id: String(a._id),
    label: a.label || "",
    fullName: a.fullName,
    phone: a.phone,
    line1: a.line1,
    line2: a.line2 || "",
    city: a.city,
    state: a.state,
    postalCode: a.postalCode,
    country: a.country,
    isDefault: a.isDefault === true,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

const ADDRESS_KEYS = [
  "fullName",
  "line1",
  "line2",
  "city",
  "state",
  "postalCode",
  "country",
  "phone",
] as const;

const BODY_KEYS = new Set<string>([...ADDRESS_KEYS, "label", "isDefault"]);

function parseLabel(raw: unknown): { label?: string; error?: string } {
  if (raw === undefined || raw === null) return { label: "" };
  if (typeof raw !== "string") return { error: "label must be a string" };
  const label = raw.trim();
  if (label.length > 40) {
    return { error: "label must be at most 40 characters" };
  }
  return { label };
}

function extractAddress(body: Record<string, unknown>): Record<string, unknown> {
  const address: Record<string, unknown> = {};
  for (const key of ADDRESS_KEYS) {
    if (body[key] !== undefined) address[key] = body[key];
  }
  return address;
}

function rejectUnknownKeys(body: Record<string, unknown>): string | null {
  for (const key of Object.keys(body)) {
    if (!BODY_KEYS.has(key)) return `Unknown field: ${key}`;
  }
  return null;
}

function parseAddressId(raw: unknown): string | null {
  if (typeof raw !== "string" || !mongoose.Types.ObjectId.isValid(raw)) {
    return null;
  }
  return raw;
}

async function clearOtherDefaults(userId: string, exceptId?: unknown): Promise<void> {
  const filter: Record<string, unknown> = { user: userId, isDefault: true };
  if (exceptId) filter._id = mongoose.trusted({ $ne: exceptId });
  await Address.updateMany(filter, { $set: { isDefault: false } });
}

async function ensureDefault(userId: string): Promise<void> {
  const existing = await Address.findOne({ user: userId, isDefault: true }).select("_id");
  if (existing) return;
  const next = await Address.findOne({ user: userId }).sort({ createdAt: 1 }).select("_id");
  if (!next) return;
  await Address.updateOne(
    { _id: (next as { _id: unknown })._id, user: userId },
    { $set: { isDefault: true } }
  );
}

// GET /api/addresses — the signed-in customer's address book.
router.get("/", async (req: Request, res: Response) => {
  try {
    const addresses = await Address.find({ user: String(req.user!.sub) }).sort({
      isDefault: -1,
      createdAt: 1,
    });
    return res.json({
      success: true,
      count: (addresses as unknown[]).length,
      data: (addresses as unknown[]).map(serialize),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load addresses" });
  }
});

// POST /api/addresses — add an address. The first saved address becomes the
// default automatically.
router.post("/", async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const unknown = rejectUnknownKeys(body);
  if (unknown) {
    return res.status(400).json({ success: false, message: unknown });
  }
  const validation = validateAddressBookAddress(extractAddress(body));
  if ("error" in validation) {
    return res.status(400).json({ success: false, message: validation.error });
  }
  const labelResult = parseLabel(body.label);
  if (labelResult.error) {
    return res.status(400).json({ success: false, message: labelResult.error });
  }
  if (body.isDefault !== undefined && typeof body.isDefault !== "boolean") {
    return res.status(400).json({ success: false, message: "isDefault must be a boolean" });
  }

  try {
    const count = await Address.countDocuments({ user: String(req.user!.sub) });
    const makeDefault = body.isDefault === true || count === 0;
    if (makeDefault) {
      await clearOtherDefaults(String(req.user!.sub));
    }
    const address = await Address.create({
      user: String(req.user!.sub),
      ...validation.values,
      label: labelResult.label,
      isDefault: makeDefault,
    });
    return res.status(201).json({ success: true, data: serialize(address) });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Only one default address is allowed. Please retry.",
      });
    }
    return res.status(500).json({ success: false, message: "Failed to save address" });
  }
});

// PUT /api/addresses/:id — update an owned address.
router.put("/:id", async (req: Request, res: Response) => {
  const addressId = parseAddressId(req.params.id);
  if (!addressId) {
    return res.status(400).json({ success: false, message: "Invalid address id" });
  }
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const unknown = rejectUnknownKeys(body);
  if (unknown) {
    return res.status(400).json({ success: false, message: unknown });
  }
  const validation = validateAddressBookAddress(extractAddress(body));
  if ("error" in validation) {
    return res.status(400).json({ success: false, message: validation.error });
  }
  const labelResult = parseLabel(body.label);
  if (labelResult.error) {
    return res.status(400).json({ success: false, message: labelResult.error });
  }
  if (body.isDefault !== undefined && typeof body.isDefault !== "boolean") {
    return res.status(400).json({ success: false, message: "isDefault must be a boolean" });
  }

  try {
    const found = await Address.findOne({ _id: addressId, user: String(req.user!.sub) });
    if (!found) {
      return res.status(404).json({ success: false, message: "Address not found" });
    }
    const address = found as unknown as AddressDoc;

    Object.assign(address, validation.values);
    if (body.label !== undefined) {
      address.label = labelResult.label;
    }

    if (body.isDefault === true) {
      await clearOtherDefaults(String(req.user!.sub), address._id);
      address.isDefault = true;
      await address.save();
      return res.json({ success: true, data: serialize(address) });
    }

    if (body.isDefault === false && address.isDefault) {
      const other = await Address.findOne({
        user: String(req.user!.sub),
        _id: mongoose.trusted({ $ne: address._id }),
      }).sort({ createdAt: 1 });
      if (other) {
        // Clear this default first so the unique partial index never sees two.
        address.isDefault = false;
        await address.save();
        (other as unknown as AddressDoc).isDefault = true;
        await (other as unknown as AddressDoc).save();
        return res.json({ success: true, data: serialize(address) });
      }
    }

    await address.save();
    return res.json({ success: true, data: serialize(address) });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Only one default address is allowed. Please retry.",
      });
    }
    return res.status(500).json({ success: false, message: "Failed to update address" });
  }
});

// POST /api/addresses/:id/default — make an owned address the default.
router.post("/:id/default", async (req: Request, res: Response) => {
  const addressId = parseAddressId(req.params.id);
  if (!addressId) {
    return res.status(400).json({ success: false, message: "Invalid address id" });
  }
  try {
    const found = await Address.findOne({ _id: addressId, user: String(req.user!.sub) });
    if (!found) {
      return res.status(404).json({ success: false, message: "Address not found" });
    }
    const address = found as unknown as AddressDoc;
    if (address.isDefault) {
      return res.json({ success: true, data: serialize(address) });
    }
    await clearOtherDefaults(String(req.user!.sub), address._id);
    address.isDefault = true;
    await address.save();
    return res.json({ success: true, data: serialize(address) });
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Only one default address is allowed. Please retry.",
      });
    }
    return res.status(500).json({ success: false, message: "Failed to set default address" });
  }
});

// DELETE /api/addresses/:id — remove an owned address. Deleting the default
// promotes the oldest remaining address so a default always exists.
router.delete("/:id", async (req: Request, res: Response) => {
  const addressId = parseAddressId(req.params.id);
  if (!addressId) {
    return res.status(400).json({ success: false, message: "Invalid address id" });
  }
  try {
    const found = await Address.findOne({ _id: addressId, user: String(req.user!.sub) });
    if (!found) {
      return res.status(404).json({ success: false, message: "Address not found" });
    }
    const address = found as unknown as AddressDoc;

    const activeOrder = await Order.exists({
      user: String(req.user!.sub),
      shippingAddressId: String(address._id),
      status: mongoose.trusted({ $in: [...ACTIVE_ORDER_STATUSES] }),
    });
    if (activeOrder) {
      return res.status(409).json({
        success: false,
        message:
          "This address is being used by an order that is still being processed and cannot be deleted yet.",
      });
    }

    const wasDefault = address.isDefault === true;
    await address.deleteOne();
    if (wasDefault) {
      await ensureDefault(String(req.user!.sub));
    }
    return res.json({ success: true, data: { id: addressId } });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to delete address" });
  }
});

export = router;
