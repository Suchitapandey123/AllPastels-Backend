import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import User = require("../models/User");
import { issueSession } from "../services/auth/tokens";
import { authRequired } from "../middleware/auth";
import { generateResetToken, hashResetToken } from "../utils/passwordReset";
import {
  generateVerificationToken,
  hashVerificationToken,
} from "../utils/emailVerification";
import {
  isEmailConfigured,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendPasswordChangedEmail,
  sendWelcomeEmail,
  sendAdminLoginAlertEmail,
} from "../utils/mailer";
import { getEnv } from "../config/env";
import { isEnabled } from "../config/notifications";
import { clientIp } from "../middleware/clientIp";
import {
  registerLimiter,
  loginIpLimiter,
  loginEmailLimiter,
  verifyEmailLimiter,
  resendVerificationLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
} from "../middleware/rateLimit";

const router = Router();

const BCRYPT_COST = 12;
const DUMMY_HASH = bcrypt.hashSync("dummy-password-not-used", BCRYPT_COST);

function passwordResetTtlMinutes(): number {
  const raw = getEnv().PASSWORD_RESET_TTL_MINUTES;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= 1440) {
    return Math.floor(raw);
  }
  return 15;
}

const PASSWORD_RESET_TTL_MINUTES = passwordResetTtlMinutes();
const PASSWORD_RESET_TTL_MS = PASSWORD_RESET_TTL_MINUTES * 60 * 1000;

function forgotMessage(): string {
  return isEmailConfigured()
    ? `If an account with that email exists, a password reset link has been sent. It expires in ${PASSWORD_RESET_TTL_MINUTES} minutes.`
    : "If an account with that email exists, reset instructions will be processed when email delivery is enabled. Email sending is currently deferred.";
}

const GENERIC_RESEND_MESSAGE =
  "If an account with that email exists and is unverified, a new verification email will be processed when email delivery is enabled.";

const GENERIC_REGISTER_MESSAGE =
  "If this email can be registered, we've sent a verification link. Please check your inbox.";

const VERIFICATION_REQUIRED_MESSAGE =
  "Email verification required. Please verify your email before logging in.";

const EMAIL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_MIN_INTERVAL_MS = 60 * 1000;

function getJwtConfig(): { secret: string; expiresIn: string } | { error: string } {
  const env = getEnv();
  const secret = env.JWT_SECRET;
  if (!secret) {
    return { error: "JWT_SECRET is not set" };
  }
  return { secret, expiresIn: env.JWT_EXPIRES_IN || "7d" };
}

function isValidEmail(email: unknown): boolean {
  if (typeof email !== "string" || email.length === 0 || email.length > 254) {
    return false;
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function normalizeEmail(email: unknown): string {
  return String(email).toLowerCase().trim();
}

const PHONE_PATTERN = /^[+]?[0-9()\- ]{6,20}$/;

function validatePhone(value: unknown): { phone?: string; error?: string } {
  if (value === undefined || value === null || value === "") {
    return { phone: "" };
  }
  if (typeof value !== "string") {
    return { error: "phone must be a string" };
  }
  const phone = value.trim();
  if (phone === "") return { phone: "" };
  if (phone.length > 20) {
    return { error: "Phone number must be at most 20 characters" };
  }
  if (!PHONE_PATTERN.test(phone)) {
    return { error: "Please enter a valid phone number" };
  }
  return { phone };
}

function safeUser(user: unknown): Record<string, unknown> {
  const u = user as {
    _id: unknown;
    name: unknown;
    email: unknown;
    phone?: unknown;
    isEmailVerified?: boolean;
    createdAt?: unknown;
  };
  return {
    id: u._id,
    name: u.name,
    email: u.email,
    phone: u.phone || "",
    isEmailVerified: !!u.isEmailVerified,
    createdAt: u.createdAt,
  };
}

// POST /api/auth/register
router.post("/register", registerLimiter, async (req: Request, res: Response) => {
  const cfg = getJwtConfig();
  if ("error" in cfg) {
    return res.status(503).json({ success: false, message: "Auth is not configured. JWT_SECRET is missing." });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { name, email, password } = body;
  if (!name || !email || !password) {
    return res.status(400).json({ success: false, message: "name, email and password are required" });
  }
  if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100) {
    return res.status(400).json({ success: false, message: "Name must be between 2 and 100 characters" });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    return res.status(400).json({ success: false, message: "Password must be between 8 and 128 characters" });
  }
  try {
    const normalized = normalizeEmail(email);
    const existing = await User.findOne({ email: normalized });
    if (existing) {
      // Same work and same body as a real sign-up, so neither timing nor
      // `emailSent` reveals that the address is registered (finding M8).
      await bcrypt.hash(password, BCRYPT_COST);
      return res.status(201).json({
        success: true,
        emailSent: isEmailConfigured(),
        message: GENERIC_REGISTER_MESSAGE,
      });
    }
    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    const user = await User.create({
      name: String(name).trim(),
      email: normalized,
      passwordHash,
      isEmailVerified: false,
    });

    const rawToken = generateVerificationToken();
    user.emailVerificationHash = hashVerificationToken(rawToken);
    user.emailVerificationExpires = new Date(Date.now() + EMAIL_TOKEN_TTL_MS);
    user.emailVerificationSentAt = new Date();
    await user.save();

    if (isEmailConfigured()) {
      try {
        await sendVerificationEmail({ to: (user as { email: string }).email, name: (user as { name: unknown }).name, rawToken });
      } catch {
        // Delivery failure stays silent: the response must match the
        // already-registered case. The user can use resend-verification.
      }
    }

    return res.status(201).json({
      success: true,
      emailSent: isEmailConfigured(),
      message: GENERIC_REGISTER_MESSAGE,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Registration failed" });
  }
});

// POST /api/auth/login
router.post("/login", loginIpLimiter, loginEmailLimiter, async (req: Request, res: Response) => {
  const cfg = getJwtConfig();
  if ("error" in cfg) {
    return res.status(503).json({ success: false, message: "Auth is not configured. JWT_SECRET is missing." });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { email, password } = body;
  if (!email || !password) {
    return res.status(400).json({ success: false, message: "email and password are required" });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  try {
    const user = await User.findOne({ email: normalizeEmail(email) }).select(
      "+passwordHash +isEmailVerified +tokenVersion"
    );
    if (!user) {
      await bcrypt.compare(String(password), DUMMY_HASH);
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    const u = user as { passwordHash: string; isEmailVerified?: boolean; isPhoneVerified?: boolean; tokenVersion?: number; _id: unknown; name: unknown; email: unknown };
    // Google / phone-only accounts have no password: same timing, same 401.
    const ok = await bcrypt.compare(String(password), u.passwordHash || DUMMY_HASH) && Boolean(u.passwordHash);
    if (!ok) {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    if (!u.isEmailVerified) {
      return res.status(403).json({ success: false, message: VERIFICATION_REQUIRED_MESSAGE });
    }
    const token = issueSession(u);
    return res.json({
      success: true,
      data: { id: u._id, name: u.name, email: u.email, isEmailVerified: true },
      token,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Login failed" });
  }
});

// POST /api/auth/admin/login
router.post("/admin/login", loginIpLimiter, loginEmailLimiter, async (req: Request, res: Response) => {
  const cfg = getJwtConfig();
  if ("error" in cfg) {
    return res.status(503).json({ success: false, message: "Auth is not configured. JWT_SECRET is missing." });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { email, password } = body;
  if (!email || !password) {
    return res.status(400).json({ success: false, message: "email and password are required" });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  try {
    const user = await User.findOne({ email: normalizeEmail(email) }).select(
      "+passwordHash +isEmailVerified +role +tokenVersion"
    );
    if (!user) {
      await bcrypt.compare(String(password), DUMMY_HASH);
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    const u = user as {
      passwordHash: string;
      isEmailVerified?: boolean;
      isPhoneVerified?: boolean;
      role?: string;
      tokenVersion?: number;
      _id: unknown;
      name: unknown;
      email: unknown;
    };
    // Google / phone-only accounts have no password: same timing, same 401.
    const ok = await bcrypt.compare(String(password), u.passwordHash || DUMMY_HASH) && Boolean(u.passwordHash);
    if (!ok || !u.isEmailVerified || u.role !== "admin") {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    const token = issueSession(u, { audience: "admin", expiresIn: "12h" });
    if (isEnabled("auth.adminLogin", "adminEmail")) {
      const ip = clientIp(req);
      Promise.resolve()
        .then(() =>
          sendAdminLoginAlertEmail({
            name: u.name,
            email: u.email,
            at: new Date(),
            ip,
            userId: u._id,
          })
        )
        .catch((err) => {
          console.error("[auth] admin login alert email failed:", err && (err as { message?: string }).message);
        });
    }
    return res.json({
      success: true,
      data: { id: u._id, name: u.name, email: u.email, isEmailVerified: true },
      token,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Login failed" });
  }
});

// GET /api/auth/verify-email
router.get("/verify-email", verifyEmailLimiter, async (req: Request, res: Response) => {
  const rawQuery = req.query && req.query.token;
  if (!rawQuery || typeof rawQuery !== "string" || rawQuery.trim().length === 0) {
    return res.status(400).json({ success: false, message: "Verification token is required", code: "missing" });
  }
  const rawToken = rawQuery.trim();
  try {
    const tokenHash = hashVerificationToken(rawToken);
    const user = await User.findOne({
      emailVerificationHash: tokenHash,
    }).select("+emailVerificationHash +emailVerificationExpires");

    if (!user || (user as { isEmailVerified?: boolean }).isEmailVerified) {
      return res.status(400).json({ success: false, message: "Invalid verification token", code: "invalid" });
    }
    const u = user as { emailVerificationExpires?: unknown };
    if (
      !u.emailVerificationExpires ||
      new Date(u.emailVerificationExpires as string | number | Date).getTime() <= Date.now()
    ) {
      return res.status(400).json({ success: false, message: "Verification token has expired", code: "expired" });
    }
    (user as { isEmailVerified: boolean }).isEmailVerified = true;
    (user as { emailVerificationHash: unknown }).emailVerificationHash = null;
    (user as { emailVerificationExpires: unknown }).emailVerificationExpires = null;
    await user.save();
    if (isEnabled("auth.welcome", "customerEmail")) {
      Promise.resolve()
        .then(() =>
          sendWelcomeEmail({
            to: (user as { email: string }).email,
            name: (user as { name: unknown }).name,
            userId: (user as { _id: unknown })._id,
          })
        )
        .catch((err) => {
          console.error("[auth] welcome email failed:", err && (err as { message?: string }).message);
        });
    }
    return res.json({ success: true, message: "Email verified successfully. You can now log in." });
  } catch {
    return res.status(500).json({ success: false, message: "Verification failed. Please try again later.", code: "server" });
  }
});

// POST /api/auth/resend-verification
router.post("/resend-verification", resendVerificationLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { email } = body;
  if (!email) {
    return res.status(400).json({ success: false, message: "email is required" });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  try {
    const user = await User.findOne({ email: normalizeEmail(email) }).select(
      "+isEmailVerified +emailVerificationHash +emailVerificationExpires +emailVerificationSentAt"
    );
    if (user && !(user as { isEmailVerified?: boolean }).isEmailVerified) {
      const lastSent = (user as { emailVerificationSentAt?: unknown }).emailVerificationSentAt
        ? new Date((user as { emailVerificationSentAt: unknown }).emailVerificationSentAt as string | number | Date).getTime()
        : 0;
      if (Date.now() - lastSent >= RESEND_MIN_INTERVAL_MS) {
        const rawToken = generateVerificationToken();
        (user as { emailVerificationHash: unknown }).emailVerificationHash = hashVerificationToken(rawToken);
        (user as { emailVerificationExpires: unknown }).emailVerificationExpires = new Date(Date.now() + EMAIL_TOKEN_TTL_MS);
        (user as { emailVerificationSentAt: unknown }).emailVerificationSentAt = new Date();
        await user.save();
        if (isEmailConfigured()) {
          try {
            await sendVerificationEmail({ to: (user as { email: string }).email, name: (user as { name: unknown }).name, rawToken });
          } catch {
            // Token already rotated; delivery failure is silent by design.
          }
        }
      }
    }
    return res.json({ success: true, message: GENERIC_RESEND_MESSAGE });
  } catch {
    return res.json({ success: true, message: GENERIC_RESEND_MESSAGE });
  }
});

// POST /api/auth/me/email
router.post("/me/email", authRequired, resendVerificationLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const emailRaw = body.email;
  if (!isValidEmail(emailRaw)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  const normalized = normalizeEmail(emailRaw);
  const genericMessage = "If this email can be added, we've sent a verification link.";
  try {
    const user = await User.findById(req.user!.sub).select(
      "+isEmailVerified +emailVerificationHash +emailVerificationExpires +emailVerificationSentAt +authProviders +email +name"
    );
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const u = user as {
      _id: unknown;
      name: unknown;
      email?: string;
      isEmailVerified?: boolean;
      authProviders?: string[];
      emailVerificationHash: unknown;
      emailVerificationExpires: unknown;
      emailVerificationSentAt: unknown;
      save: () => Promise<unknown>;
    };

    if (u.isEmailVerified === true) {
      return res.status(409).json({ success: false, message: "Your account already has a verified email." });
    }

    const existing = await User.findOne({ email: normalized });
    const existingId = existing ? String((existing as { _id: unknown })._id) : null;
    if (existingId && existingId !== String(req.user!.sub)) {
      return res.status(200).json({ success: true, emailSent: isEmailConfigured(), message: genericMessage });
    }

    const rawToken = generateVerificationToken();
    u.email = normalized;
    u.isEmailVerified = false;
    u.emailVerificationHash = hashVerificationToken(rawToken);
    u.emailVerificationExpires = new Date(Date.now() + EMAIL_TOKEN_TTL_MS);
    u.emailVerificationSentAt = new Date();

    try {
      await u.save();
    } catch (err) {
      const codeErr = (err as { code?: number })?.code;
      if (codeErr === 11000) {
        return res.status(200).json({ success: true, emailSent: isEmailConfigured(), message: genericMessage });
      }
      return res.status(500).json({ success: false, message: "Failed to update email" });
    }

    if (isEmailConfigured()) {
      try {
        await sendVerificationEmail({ to: (u.email as string), name: u.name, rawToken });
      } catch {
        // Delivery failure stays silent.
      }
    }

    return res.status(200).json({
      success: true,
      message: genericMessage,
      emailSent: isEmailConfigured(),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to update email" });
  }
});

// GET /api/auth/me
router.get("/me", authRequired, async (req: Request, res: Response) => {
  try {
    const user = await User.findById(req.user!.sub).select(
      "-passwordHash -resetPasswordHash -resetPasswordExpires -emailVerificationHash -emailVerificationExpires -emailVerificationSentAt"
    );
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const u = user as { _id: unknown; name: unknown; email: unknown; phone?: unknown; isEmailVerified?: boolean; isPhoneVerified?: boolean; authProviders?: string[]; createdAt: unknown };
    return res.json({
      success: true,
      data: {
        id: u._id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        isEmailVerified: !!u.isEmailVerified,
        isPhoneVerified: !!u.isPhoneVerified,
        authProviders: Array.isArray(u.authProviders) ? u.authProviders : [],
        createdAt: u.createdAt,
      },
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to fetch profile" });
  }
});

// PUT /api/auth/profile — update the authenticated customer's own profile.
// Changing the email address re-verifies it through the existing
// single-use email verification flow; the current session stays valid.
router.put("/profile", authRequired, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { name, email, phone } = body;

  if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100) {
    return res.status(400).json({
      success: false,
      message: "Name must be between 2 and 100 characters",
    });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({
      success: false,
      message: "A valid email address is required",
    });
  }
  const phoneResult = validatePhone(phone);
  if (phoneResult.error) {
    return res.status(400).json({ success: false, message: phoneResult.error });
  }

  const normalizedEmail = normalizeEmail(email);
  try {
    const user = await User.findById(req.user!.sub).select(
      "+isEmailVerified +emailVerificationHash +emailVerificationExpires +emailVerificationSentAt"
    );
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const u = user as {
      _id: unknown;
      name: string;
      email?: string;
      phone?: string;
      isEmailVerified?: boolean;
      emailVerificationHash: unknown;
      emailVerificationExpires: unknown;
      emailVerificationSentAt: unknown;
      save: () => Promise<unknown>;
    };

    if (normalizedEmail !== u.email) {
      const existing = await User.findOne({
        email: normalizedEmail,
        _id: mongoose.trusted({ $ne: u._id }),
      }).select("_id");
      if (existing) {
        return res.status(409).json({
          success: false,
          message: "Email already registered",
        });
      }
    }

    u.name = name.trim();
    // Normalise an empty phone to undefined so the partial unique index on
    // `phone` never treats every profile without a number as a duplicate.
    u.phone = phoneResult.phone ? phoneResult.phone : undefined;

    let emailVerificationRequired = false;
    let emailSent = false;
    if (normalizedEmail !== u.email) {
      u.email = normalizedEmail;
      u.isEmailVerified = false;
      const rawToken = generateVerificationToken();
      u.emailVerificationHash = hashVerificationToken(rawToken);
      u.emailVerificationExpires = new Date(Date.now() + EMAIL_TOKEN_TTL_MS);
      u.emailVerificationSentAt = new Date();
      emailVerificationRequired = true;
      await u.save();

      if (isEmailConfigured()) {
        try {
          await sendVerificationEmail({
            to: normalizedEmail,
            name: u.name,
            rawToken,
          });
          emailSent = true;
        } catch {
          emailSent = false;
        }
      }
    } else {
      await u.save();
    }

    return res.json({
      success: true,
      data: safeUser(u),
      emailVerificationRequired,
      emailSent,
      message: emailVerificationRequired
        ? emailSent
          ? "Profile updated. Please check your new email address to verify it."
          : "Profile updated. Email delivery is not configured yet, so verification is pending."
        : "Profile updated.",
    });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 11000) {
      return res.status(409).json({ success: false, message: "Email already registered" });
    }
    return res.status(500).json({ success: false, message: "Failed to update profile" });
  }
});

// POST /api/auth/forgot-password
router.post("/forgot-password", forgotPasswordLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { email } = body;
  if (!email) {
    return res.status(400).json({ success: false, message: "email is required" });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  const message = forgotMessage();
  const deliveryEnabled = isEmailConfigured();
  try {
    const user = await User.findOne({ email: normalizeEmail(email) }).select(
      "+resetPasswordHash +resetPasswordExpires"
    );
    if (user) {
      const rawToken = generateResetToken();
      (user as { resetPasswordHash: unknown }).resetPasswordHash = hashResetToken(rawToken);
      (user as { resetPasswordExpires: unknown }).resetPasswordExpires = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
      await user.save();
      if (deliveryEnabled) {
        try {
          await sendPasswordResetEmail({
            to: (user as { email: string }).email,
            name: (user as { name: unknown }).name,
            rawToken,
            expiresInMinutes: PASSWORD_RESET_TTL_MINUTES,
          });
        } catch {
          // Token is already rotated; the visitor can request a new link.
        }
      }
    }
    return res.json({ success: true, message, emailSent: deliveryEnabled });
  } catch {
    return res.json({ success: true, message, emailSent: deliveryEnabled });
  }
});

// POST /api/auth/reset-password
router.post("/reset-password", resetPasswordLimiter, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { token, newPassword } = body;
  if (!token || !newPassword) {
    return res.status(400).json({ success: false, message: "token and newPassword are required" });
  }
  if (
    typeof newPassword !== "string" ||
    newPassword.length < 8 ||
    newPassword.length > 128
  ) {
    return res.status(400).json({ success: false, message: "Password must be between 8 and 128 characters" });
  }
  try {
    const tokenHash = hashResetToken(String(token));
    const user = await User.findOne({
      resetPasswordHash: tokenHash,
      resetPasswordExpires: mongoose.trusted({ $gt: new Date() }),
    }).select("+passwordHash +resetPasswordHash +resetPasswordExpires +tokenVersion");

    if (!user) {
      return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
    }
    (user as { passwordHash: string }).passwordHash = await bcrypt.hash(String(newPassword), BCRYPT_COST);
    (user as { resetPasswordHash: unknown }).resetPasswordHash = null;
    (user as { resetPasswordExpires: unknown }).resetPasswordExpires = null;
    const tv = (user as { tokenVersion?: number }).tokenVersion || 0;
    (user as { tokenVersion: number }).tokenVersion = tv + 1;
    const changedAt = new Date();
    await user.save();
    if (isEnabled("auth.passwordChanged", "customerEmail") && isEmailConfigured()) {
      Promise.resolve()
        .then(() =>
          sendPasswordChangedEmail({
            to: (user as { email: string }).email,
            name: (user as { name: unknown }).name,
            at: changedAt,
            userId: (user as { _id: unknown })._id,
          })
        )
        .catch((err) => {
          console.error("[auth] password changed email failed:", err && (err as { message?: string }).message);
        });
    }
    return res.json({ success: true, message: "Password has been reset" });
  } catch {
    return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
  }
});

export = router;
