const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
    },
    // Administrative privilege. Database-backed: existing JWTs carry no role
    // claim, so authorization must always be resolved from the user document.
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
      select: false,
    },
    // SHA-256 hash of reset token only. Raw token is never stored or logged.
    resetPasswordHash: {
      type: String,
      default: null,
      select: false,
    },
    resetPasswordExpires: {
      type: Date,
      default: null,
      select: false,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    // SHA-256 hash of email-verification token only. Raw token is never stored or logged.
    emailVerificationHash: {
      type: String,
      default: null,
      select: false,
    },
    emailVerificationExpires: {
      type: Date,
      default: null,
      select: false,
    },
    emailVerificationSentAt: {
      type: Date,
      default: null,
      select: false,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("User", userSchema);
