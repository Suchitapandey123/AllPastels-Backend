import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      lowercase: true,
      trim: true,
    },
    // Optional contact number shown on the customer profile. Kept separate
    // from the order's shipping-address phone snapshot, which is immutable.
    // Default stays undefined (not "") so the partial unique index only
    // applies to accounts that actually supply a phone number.
    phone: {
      type: String,
      trim: true,
      maxlength: 20,
      default: undefined,
    },
    passwordHash: {
      type: String,
      select: false,
    },
    googleId: {
      type: String,
      default: undefined,
      select: false,
    },
    authProviders: {
      type: [String],
      enum: ["password", "google", "phone"],
      default: ["password"],
    },
    isPhoneVerified: {
      type: Boolean,
      default: false,
    },
    // Administrative privilege. Database-backed: existing JWTs carry no role
    // claim, so authorization must always be resolved from the user document.
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
      select: false,
    },
    // Bumped on password reset / logout-all; JWTs carrying an older value are rejected.
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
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

userSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: "string" } }, name: "email_unique" }
);
userSchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: "string" } }, name: "phone_unique" }
);
userSchema.index(
  { googleId: 1 },
  { unique: true, partialFilterExpression: { googleId: { $type: "string" } }, name: "googleId_unique" }
);

userSchema.pre("validate", function () {
  const doc = this as unknown as { email?: unknown; phone?: unknown; invalidate: (path: string, msg: string) => void };
  const hasEmail = typeof doc.email === "string" && doc.email.trim().length > 0;
  const hasPhone = typeof doc.phone === "string" && doc.phone.trim().length > 0;
  if (!hasEmail && !hasPhone) {
    doc.invalidate("email", "Email or phone is required");
  }
});

const User = mongoose.model("User", userSchema);

export = User;
