const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const User = require("../models/User");
const { authRequired } = require("../middleware/auth");
const { generateResetToken, hashResetToken } = require("../utils/passwordReset");
const {
  generateVerificationToken,
  hashVerificationToken,
} = require("../utils/emailVerification");
const {
  isEmailConfigured,
  sendVerificationEmail,
  sendPasswordResetEmail,
} = require("../utils/mailer");

const router = express.Router();

function passwordResetTtlMinutes() {
  const raw = Number(process.env.PASSWORD_RESET_TTL_MINUTES);
  return Number.isFinite(raw) && raw > 0 && raw <= 1440 ? Math.floor(raw) : 15;
}

const PASSWORD_RESET_TTL_MINUTES = passwordResetTtlMinutes();
const PASSWORD_RESET_TTL_MS = PASSWORD_RESET_TTL_MINUTES * 60 * 1000;

function forgotMessage() {
  return isEmailConfigured()
    ? `If an account with that email exists, a password reset link has been sent. It expires in ${PASSWORD_RESET_TTL_MINUTES} minutes.`
    : "If an account with that email exists, reset instructions will be processed when email delivery is enabled. Email sending is currently deferred.";
}

const GENERIC_RESEND_MESSAGE =
  "If an account with that email exists and is unverified, a new verification email will be processed when email delivery is enabled.";

const VERIFICATION_REQUIRED_MESSAGE =
  "Email verification required. Please verify your email before logging in.";

const EMAIL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_MIN_INTERVAL_MS = 60 * 1000;

function getJwtConfig() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return { error: "JWT_SECRET is not set" };
  }
  return { secret, expiresIn: process.env.JWT_EXPIRES_IN || "7d" };
}

function signToken(userId, emailVerified) {
  const { secret, expiresIn } = getJwtConfig();
  return jwt.sign({ sub: userId, emailVerified: !!emailVerified }, secret, {
    expiresIn,
  });
}

function isValidEmail(email) {
  if (typeof email !== "string" || email.length === 0 || email.length > 254) {
    return false;
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function normalizeEmail(email) {
  return String(email).toLowerCase().trim();
}

// Rate limit: max 5 resend requests per hour per IP. Always JSON shaped.
const resendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      message: "Too many verification requests, please try again later.",
    });
  },
});

// Rate limit: max 5 reset requests per hour per IP. Always JSON shaped.
const forgotLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      message: "Too many reset requests, please try again later.",
    });
  },
});

// POST /api/auth/register — creates UNVERIFIED user, sends verification email
router.post("/register", async (req, res) => {
  const cfg = getJwtConfig();
  if (cfg.error) {
    return res.status(503).json({ success: false, message: "Auth is not configured. JWT_SECRET is missing." });
  }
  const { name, email, password } = req.body || {};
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
      return res.status(409).json({ success: false, message: "Email already registered" });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({
      name: String(name).trim(),
      email: normalized,
      passwordHash,
      isEmailVerified: false,
    });

    // Single-use expiring verification token: store hash only, never log/return raw.
    const rawToken = generateVerificationToken();
    user.emailVerificationHash = hashVerificationToken(rawToken);
    user.emailVerificationExpires = new Date(Date.now() + EMAIL_TOKEN_TTL_MS);
    user.emailVerificationSentAt = new Date();
    await user.save();

    let emailSent = false;
    if (isEmailConfigured()) {
      try {
        await sendVerificationEmail({ to: user.email, name: user.name, rawToken });
        emailSent = true;
      } catch (err) {
        emailSent = false;
      }
    }

    return res.status(201).json({
      success: true,
      data: { id: user._id, name: user.name, email: user.email, isEmailVerified: false },
      emailSent,
      message: emailSent
        ? "Registration successful. Please check your email to verify your account."
        : "Registration successful. Email delivery is not configured yet, so no verification email was sent. Please use the resend endpoint after SMTP is configured.",
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Registration failed" });
  }
});

// POST /api/auth/login — rejects unverified users with a clear message
router.post("/login", async (req, res) => {
  const cfg = getJwtConfig();
  if (cfg.error) {
    return res.status(503).json({ success: false, message: "Auth is not configured. JWT_SECRET is missing." });
  }
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ success: false, message: "email and password are required" });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, message: "A valid email address is required" });
  }
  try {
    const user = await User.findOne({ email: normalizeEmail(email) }).select(
      "+passwordHash +isEmailVerified"
    );
    if (!user) {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    const ok = await bcrypt.compare(String(password), user.passwordHash);
    if (!ok) {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    if (!user.isEmailVerified) {
      return res.status(403).json({ success: false, message: VERIFICATION_REQUIRED_MESSAGE });
    }
    const token = signToken(user._id.toString(), true);
    return res.json({
      success: true,
      data: { id: user._id, name: user.name, email: user.email, isEmailVerified: true },
      token,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Login failed" });
  }
});

// GET /api/auth/verify-email?token=... — single-use, expires, marks verified
router.get("/verify-email", async (req, res) => {
  const rawQuery = req.query && req.query.token;
  if (!rawQuery || typeof rawQuery !== "string" || rawQuery.trim().length === 0) {
    return res.status(400).json({ success: false, message: "Verification token is required", code: "missing" });
  }
  // Defensive trim only (email clients may add whitespace); hex tokens are
  // otherwise used verbatim so validation strength is unchanged.
  const rawToken = rawQuery.trim();
  try {
    const tokenHash = hashVerificationToken(rawToken);
    // Look up by hash alone so an expired (but otherwise valid) link can be
    // reported as expired rather than mislabelled as invalid, and vice versa.
    const user = await User.findOne({
      emailVerificationHash: tokenHash,
    }).select("+emailVerificationHash +emailVerificationExpires");

    if (!user || user.isEmailVerified) {
      return res.status(400).json({ success: false, message: "Invalid verification token", code: "invalid" });
    }
    if (
      !user.emailVerificationExpires ||
      new Date(user.emailVerificationExpires).getTime() <= Date.now()
    ) {
      return res.status(400).json({ success: false, message: "Verification token has expired", code: "expired" });
    }
    user.isEmailVerified = true;
    user.emailVerificationHash = null;
    user.emailVerificationExpires = null;
    await user.save();
    return res.json({ success: true, message: "Email verified successfully. You can now log in." });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Verification failed. Please try again later.", code: "server" });
  }
});

// POST /api/auth/resend-verification — rate-limited, generic, rotates token
router.post("/resend-verification", resendLimiter, async (req, res) => {
  const { email } = req.body || {};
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
    if (user && !user.isEmailVerified) {
      const lastSent = user.emailVerificationSentAt
        ? new Date(user.emailVerificationSentAt).getTime()
        : 0;
      if (Date.now() - lastSent >= RESEND_MIN_INTERVAL_MS) {
        // Invalidate older token by overwriting hash + expiry.
        const rawToken = generateVerificationToken();
        user.emailVerificationHash = hashVerificationToken(rawToken);
        user.emailVerificationExpires = new Date(Date.now() + EMAIL_TOKEN_TTL_MS);
        user.emailVerificationSentAt = new Date();
        await user.save();
        if (isEmailConfigured()) {
          try {
            await sendVerificationEmail({ to: user.email, name: user.name, rawToken });
          } catch (err) {
            // Token already rotated; delivery failure is silent by design.
          }
        }
      }
    }
    // Always generic: never reveal registration or verification status.
    return res.json({ success: true, message: GENERIC_RESEND_MESSAGE });
  } catch (err) {
    return res.json({ success: true, message: GENERIC_RESEND_MESSAGE });
  }
});

// GET /api/auth/me — current user profile; safe fields only
router.get("/me", authRequired, async (req, res) => {
  try {
    const user = await User.findById(req.user.sub).select(
      "-passwordHash -resetPasswordHash -resetPasswordExpires -emailVerificationHash -emailVerificationExpires -emailVerificationSentAt"
    );
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    return res.json({
      success: true,
      data: {
        id: user._id,
        name: user.name,
        email: user.email,
        isEmailVerified: !!user.isEmailVerified,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to fetch profile" });
  }
});

// POST /api/auth/forgot-password — single-use expiring token + reset email
router.post("/forgot-password", forgotLimiter, async (req, res) => {
  const { email } = req.body || {};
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
      user.resetPasswordHash = hashResetToken(rawToken);
      user.resetPasswordExpires = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
      await user.save();
      // Store the hash only; the raw token leaves solely in the reset email.
      // Delivery failures stay silent so the response never reveals whether
      // the account exists.
      if (deliveryEnabled) {
        try {
          await sendPasswordResetEmail({
            to: user.email,
            name: user.name,
            rawToken,
            expiresInMinutes: PASSWORD_RESET_TTL_MINUTES,
          });
        } catch (err) {
          // Token is already rotated; the visitor can request a new link.
        }
      }
    }
    return res.json({ success: true, message, emailSent: deliveryEnabled });
  } catch (err) {
    // Always generic to avoid user enumeration
    return res.json({ success: true, message, emailSent: deliveryEnabled });
  }
});

// POST /api/auth/reset-password
router.post("/reset-password", async (req, res) => {
  const { token, newPassword } = req.body || {};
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
      resetPasswordExpires: { $gt: new Date() },
    }).select("+passwordHash +resetPasswordHash +resetPasswordExpires");

    if (!user) {
      return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
    }
    user.passwordHash = await bcrypt.hash(String(newPassword), 10);
    user.resetPasswordHash = null;
    user.resetPasswordExpires = null;
    await user.save();
    return res.json({ success: true, message: "Password has been reset" });
  } catch (err) {
    return res.status(400).json({ success: false, message: "Invalid or expired reset token" });
  }
});

module.exports = router;
