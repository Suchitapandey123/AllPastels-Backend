import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import ContactMessage = require("../models/ContactMessage");
import { clientIp } from "../middleware/clientIp";
import { contactLimiter } from "../middleware/rateLimit";
import { requireAdmin } from "../middleware/auth";
import { parseQueryInt } from "../utils/pagination";
import { notifyContactReceived } from "../utils/contactNotifications";

const TOPICS = ContactMessage.TOPICS as unknown as [string, ...string[]];

const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email().max(254),
  topic: z.enum(TOPICS as [string, ...string[]]),
  message: z.string().trim().min(10).max(2000),
  orderNumber: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      const t = v.trim();
      if (t === "") return null;
      return t.toUpperCase();
    })
    .refine((v) => v === undefined || v === null || /^AP-\d{5}$/.test(v), {
      message: "Invalid order number",
    }),
  website: z.string().optional(),
});

const router = Router();

router.post("/", contactLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;

  if (typeof body.website === "string" && body.website.trim() !== "") {
    return res.status(202).json({
      success: true,
      message: "Thanks — we'll reply within one working day.",
    });
  }

  const parsed = contactSchema.safeParse(body);
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "");
      if (field && !errors[field]) {
        errors[field] = issue.message;
      }
    }
    return res.status(400).json({
      success: false,
      message: "Please check the form and try again.",
      errors,
    });
  }

  const data = parsed.data;
  try {
    const doc = await ContactMessage.create({
      name: data.name,
      email: data.email,
      orderNumber: data.orderNumber ?? null,
      topic: data.topic as (typeof ContactMessage.TOPICS)[number],
      message: data.message,
      ip: clientIp(req),
    });

    res.status(202).json({
      success: true,
      message: "Thanks — we'll reply within one working day.",
    });

    void notifyContactReceived(doc).catch(() => {});
    return;
  } catch {
    return res.status(500).json({
      success: false,
      message: "We couldn't send your message. Please try again.",
    });
  }
});

const STATUSES = ["new", "replied", "closed"] as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\\\$&");
}

// GET / — admin list
router.get("/", requireAdmin, async (req: Request, res: Response) => {
  try {
    const statusRaw = req.query.status;
    if (statusRaw !== undefined) {
      if (typeof statusRaw !== "string" || !STATUSES.includes(statusRaw as (typeof STATUSES)[number])) {
        return res.status(400).json({ success: false, message: "Invalid status filter" });
      }
    }

    const qRaw = req.query.q;
    if (qRaw !== undefined) {
      if (typeof qRaw !== "string" || qRaw.length > 100) {
        return res.status(400).json({ success: false, message: "Invalid search term" });
      }
    }

    const pageRaw = req.query.page;
    const limitRaw = req.query.limit;

    let page = 1;
    let limit = 20;
    if (pageRaw !== undefined) {
      const parsed = parseQueryInt(pageRaw);
      if (parsed === null || parsed < 1) {
        return res.status(400).json({ success: false, message: "Invalid pagination" });
      }
      page = parsed;
    }
    if (limitRaw !== undefined) {
      const parsed = parseQueryInt(limitRaw);
      if (parsed === null || parsed < 1 || parsed > 100) {
        return res.status(400).json({ success: false, message: "Invalid pagination" });
      }
      limit = parsed;
    }

    const filter: Record<string, unknown> = {};
    if (typeof statusRaw === "string") {
      filter.status = statusRaw;
    }
    if (typeof qRaw === "string" && qRaw.length > 0) {
      const escaped = escapeRegex(qRaw);
      const regex = new RegExp(escaped, "i");
      filter.$or = [
        { name: regex },
        { email: regex },
        { orderNumber: regex },
        { message: regex },
      ];
    }

    const [newC, repliedC, closedC] = await Promise.all([
      ContactMessage.countDocuments({ status: "new" }),
      ContactMessage.countDocuments({ status: "replied" }),
      ContactMessage.countDocuments({ status: "closed" }),
    ]);
    const summary = {
      new: newC,
      replied: repliedC,
      closed: closedC,
      all: newC + repliedC + closedC,
    };

    const total = await ContactMessage.countDocuments(filter as never);
    const data = await ContactMessage.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("-ip")
      .lean();

    return res.json({
      success: true,
      count: (data as unknown[]).length,
      total,
      page,
      limit,
      data,
      summary,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load messages" });
  }
});

// GET /:id — admin detail
router.get("/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid message id" });
  }
  try {
    const doc = await ContactMessage.findById(id).lean();
    if (!doc) {
      return res.status(404).json({ success: false, message: "Message not found" });
    }
    return res.json({ success: true, data: doc });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load messages" });
  }
});

// PATCH /:id — admin update
router.patch("/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid message id" });
  }

  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  const hasStatus = Object.prototype.hasOwnProperty.call(body, "status");
  const hasAdminNote = Object.prototype.hasOwnProperty.call(body, "adminNote");

  if (!hasStatus && !hasAdminNote) {
    return res.status(400).json({ success: false, message: "Nothing to update" });
  }

  if (hasStatus) {
    const s = body.status;
    if (typeof s !== "string" || !STATUSES.includes(s as (typeof STATUSES)[number])) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }
  }

  if (hasAdminNote) {
    const n = body.adminNote;
    if (typeof n !== "string" || n.trim().length > 2000) {
      return res.status(400).json({ success: false, message: "Invalid admin note" });
    }
  }

  try {
    const doc = await ContactMessage.findById(id);
    if (!doc) {
      return res.status(404).json({ success: false, message: "Message not found" });
    }

    const previousStatus = (doc as { status: string }).status;

    if (hasStatus) {
      const newStatus = body.status as string;
      (doc as { status: string }).status = newStatus;

      if (newStatus === "replied" && !(doc as { repliedAt?: Date | null }).repliedAt) {
        (doc as { repliedAt: Date | null }).repliedAt = new Date();
      }
      if (newStatus === "closed") {
        (doc as { closedAt: Date | null }).closedAt = new Date();
      } else if (previousStatus === "closed") {
        (doc as { closedAt: Date | null }).closedAt = null;
      }
    }

    if (hasAdminNote) {
      (doc as { adminNote: string }).adminNote = (body.adminNote as string).trim();
    }

    (doc as { updatedBy: unknown }).updatedBy = req.user!.sub;

    await (doc as { save: () => Promise<unknown> }).save();

    return res.json({ success: true, data: doc });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to update message" });
  }
});

export = router;
