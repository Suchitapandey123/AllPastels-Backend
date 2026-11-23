import { Router } from "express";
import type { Request, Response } from "express";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { z } from "zod";
import User = require("../models/User");
import OtpChallenge = require("../models/OtpChallenge");
import { issueSession } from "../services/auth/tokens";
import { clientIp } from "../middleware/clientIp";
import { authRequired } from "../middleware/auth";
import { otpRequestIpLimiter, otpVerifyIpLimiter } from "../middleware/rateLimit";
import { normalizePhone } from "../utils/phone";
import { deliverOtp, hashOtp } from "../services/otp";

const router = Router();

const verifySchema = z.object({
  phone: z.unknown(),
  code: z.string().regex(/^\d{6}$/),
  name: z.string().trim().min(2).max(100).optional(),
});

async function sendOtpChallenge(phone: string, req: Request, res: Response): Promise<void> {
  const now = new Date();
  const latest = await OtpChallenge.findOne({ phone }).sort({ createdAt: -1 });
  if (latest && latest.createdAt) {
    const diff = now.getTime() - new Date(latest.createdAt as Date).getTime();
    if (diff < 60 * 1000) {
      const retryAfter = Math.max(1, Math.ceil((60 * 1000 - diff) / 1000));
      res.status(429).json({
        success: false,
        message: "Please wait before requesting another code.",
        retryAfter,
      });
      return;
    }
  }

  const since = new Date(now.getTime() - 60 * 60 * 1000);
  const recentCount = await OtpChallenge.countDocuments({
    phone,
    createdAt: mongoose.trusted({ $gte: since }),
  });
  if (recentCount >= 5) {
    res.status(429).json({
      success: false,
      message: "Too many code requests. Please try again later.",
    });
    return;
  }

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);
  const challenge = await OtpChallenge.create({
    phone,
    codeHash: hashOtp(phone, code),
    expiresAt,
    ip: clientIp(req),
  });

  const delivery = await deliverOtp(phone, code);
  if (!delivery.ok) {
    await OtpChallenge.deleteOne({ _id: challenge._id });
    res.status(503).json({
      success: false,
      message: "We couldn't send the code right now. Please try again.",
    });
    return;
  }

  res.status(200).json({
    success: true,
    message: "We've sent a 6-digit code on WhatsApp.",
    expiresIn: 300,
    resendIn: 60,
  });
}

async function consumeValidChallenge(phone: string, code: string): Promise<boolean> {
  const now = new Date();
  const challenge = await OtpChallenge.findOne({
    phone,
    consumedAt: null,
    expiresAt: mongoose.trusted({ $gt: now }),
  }).sort({ createdAt: -1 });

  if (!challenge) {
    return false;
  }

  const spent = await OtpChallenge.findOneAndUpdate(
    { _id: challenge._id, consumedAt: null, attempts: mongoose.trusted({ $lt: 5 }) },
    { $inc: { attempts: 1 } },
    { new: true }
  );
  if (!spent) {
    await OtpChallenge.updateOne({ _id: challenge._id }, { $set: { consumedAt: now } });
    return false;
  }

  const expected = Buffer.from(challenge.codeHash as string, "utf8");
  const actual = Buffer.from(hashOtp(phone, code), "utf8");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return false;
  }

  const consumed = await OtpChallenge.findOneAndUpdate(
    { _id: challenge._id, consumedAt: null },
    { $set: { consumedAt: now } },
    { new: true }
  );
  if (!consumed) {
    return false;
  }
  return true;
}

router.post("/otp/request", otpRequestIpLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const phone = normalizePhone(body.phone);
  if (!phone) {
    return res.status(400).json({ success: false, message: "Enter a valid mobile number" });
  }
  await sendOtpChallenge(phone, req, res);
});

router.post("/otp/verify", otpVerifyIpLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const parsed = verifySchema.safeParse(body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, message: "Invalid or expired code" });
  }

  const phone = normalizePhone(parsed.data.phone);
  if (!phone) {
    return res.status(400).json({ success: false, message: "Invalid or expired code" });
  }

  const code = parsed.data.code;
  const name = parsed.data.name;

  const userDoc = await User.findOne({ phone }).select("+tokenVersion +authProviders +isPhoneVerified +isEmailVerified");

  if (!userDoc && !name) {
    return res.status(400).json({
      success: false,
      code: "NAME_REQUIRED",
      message: "Tell us your name to create your account",
    });
  }

  const ok = await consumeValidChallenge(phone, code);
  if (!ok) {
    return res.status(400).json({ success: false, message: "Invalid or expired code" });
  }

  let isNewUser = false;
  let user: unknown = userDoc as unknown;
  if (user) {
    (user as { isPhoneVerified: boolean }).isPhoneVerified = true;
    const providers = Array.isArray((user as { authProviders?: string[] }).authProviders)
      ? (user as { authProviders: string[] }).authProviders
      : [];
    if (!providers.includes("phone")) providers.push("phone");
    (user as { authProviders: string[] }).authProviders = providers;
    await (user as { save: () => Promise<unknown> }).save();
  } else {
    try {
      user = await User.create({
        name: String(name).trim(),
        phone,
        isPhoneVerified: true,
        authProviders: ["phone"],
      });
      isNewUser = true;
    } catch (err) {
      const codeErr = (err as { code?: number })?.code;
      if (codeErr === 11000) {
        return res.status(409).json({ success: false, message: "Please try signing in again." });
      }
      return res.status(500).json({ success: false, message: "Login failed" });
    }
  }

  const uu = user as { _id: unknown; name: unknown; email: unknown; phone: unknown; isEmailVerified?: boolean; isPhoneVerified?: boolean; tokenVersion?: number };
  const token = issueSession(uu);
  return res.status(200).json({
    success: true,
    data: {
      id: uu._id,
      name: uu.name,
      email: uu.email,
      phone: uu.phone,
      isEmailVerified: !!uu.isEmailVerified,
      isPhoneVerified: !!uu.isPhoneVerified,
    },
    token,
    isNewUser,
  });
});

router.post("/me/phone/request", authRequired, otpRequestIpLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const phone = normalizePhone(body.phone);
  if (!phone) {
    return res.status(400).json({ success: false, message: "Enter a valid mobile number" });
  }

  const user = await User.findById(req.user!.sub).select("+phone +isPhoneVerified");
  const u = user as { _id: unknown; phone?: string; isPhoneVerified?: boolean } | null;

  if (u && u.isPhoneVerified === true && u.phone === phone) {
    return res.status(200).json({ success: true, message: "This number is already on your account." });
  }

  const other = await User.findOne({ phone });
  const otherId = other ? String((other as { _id: unknown })._id) : null;
  if (otherId && otherId !== String(req.user!.sub)) {
    return res.status(200).json({
      success: true,
      message: "We've sent a 6-digit code on WhatsApp.",
      expiresIn: 300,
      resendIn: 60,
    });
  }

  await sendOtpChallenge(phone, req, res);
});

router.post("/me/phone/verify", authRequired, otpVerifyIpLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const parsed = verifySchema.safeParse(body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, message: "Invalid or expired code" });
  }

  const phone = normalizePhone(parsed.data.phone);
  if (!phone) {
    return res.status(400).json({ success: false, message: "Invalid or expired code" });
  }

  const code = parsed.data.code;

  const ok = await consumeValidChallenge(phone, code);
  if (!ok) {
    return res.status(400).json({ success: false, message: "Invalid or expired code" });
  }

  const user = await User.findById(req.user!.sub).select("+authProviders +isPhoneVerified +phone +name +email +isEmailVerified");
  if (!user) {
    return res.status(404).json({ success: false, message: "User not found" });
  }
  const u = user as {
    _id: unknown;
    name: unknown;
    email: unknown;
    phone: unknown;
    isEmailVerified?: boolean;
    isPhoneVerified?: boolean;
    authProviders?: string[];
    save: () => Promise<unknown>;
  };

  u.phone = phone;
  u.isPhoneVerified = true;
  const providers = Array.isArray(u.authProviders) ? u.authProviders : [];
  if (!providers.includes("phone")) providers.push("phone");
  u.authProviders = providers;

  try {
    await u.save();
  } catch (err) {
    const codeErr = (err as { code?: number })?.code;
    if (codeErr === 11000) {
      return res.status(409).json({ success: false, message: "This number can't be added. Please use another one." });
    }
    return res.status(500).json({ success: false, message: "Failed to update phone" });
  }

  return res.status(200).json({
    success: true,
    data: {
      id: u._id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      isEmailVerified: !!u.isEmailVerified,
      isPhoneVerified: !!u.isPhoneVerified,
    },
  });
});

export = router;
