const crypto = require("crypto");

function hashVerificationToken(rawToken) {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function generateVerificationToken() {
  // 32 random bytes hex-encoded. Caller must never log or return this value.
  return crypto.randomBytes(32).toString("hex");
}

module.exports = { hashVerificationToken, generateVerificationToken };
