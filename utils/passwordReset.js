const crypto = require("crypto");

function hashResetToken(rawToken) {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function generateResetToken() {
  // 32 random bytes hex-encoded. Caller must never log or return this value.
  return crypto.randomBytes(32).toString("hex");
}

module.exports = { hashResetToken, generateResetToken };
