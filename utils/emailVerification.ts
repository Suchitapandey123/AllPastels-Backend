import crypto from "crypto";

export function hashVerificationToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function generateVerificationToken(): string {
  // 32 random bytes hex-encoded. Caller must never log or return this value.
  return crypto.randomBytes(32).toString("hex");
}