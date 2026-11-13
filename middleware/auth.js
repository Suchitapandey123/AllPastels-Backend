const jwt = require("jsonwebtoken");
const User = require("../models/User");

function authRequired(req, res, next) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    return res.status(503).json({
      success: false,
      message: "Auth is not configured. JWT_SECRET is missing.",
    });
  }

  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({
      success: false,
      message: "Authorization token required",
    });
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    req.user = payload;
    return next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token",
    });
  }
}

// For future protected routes: requires a token issued to a verified email.
// Tokens issued before email verification are treated as unverified (403).
function requireVerified(req, res, next) {
  return authRequired(req, res, () => {
    if (req.user && req.user.emailVerified === true) {
      return next();
    }
    return res.status(403).json({
      success: false,
      message:
        "Email verification required. Please verify your email before accessing this resource.",
    });
  });
}

// Attaches req.user when a valid Bearer token is present. Missing token = guest.
// A token that is present but invalid is rejected so it can never silently
// downgrade an authenticated request to guest checkout.
function optionalAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    return next();
  }
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    return res.status(503).json({
      success: false,
      message: "Auth is not configured. JWT_SECRET is missing.",
    });
  }
  try {
    req.user = jwt.verify(token, jwtSecret);
    return next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token",
    });
  }
}

// Admin-only access. Authorization is DB-backed: existing tokens issued before
// the role field existed carry no role claim, so the role must always come from
// the user document, never from the JWT payload. A verified email is required,
// consistent with requireVerified above.
async function requireAdmin(req, res, next) {
  return authRequired(req, res, async () => {
    try {
      const user = await User.findById(req.user.sub).select("+role +isEmailVerified");
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "User account not found",
        });
      }
      if (!user.isEmailVerified) {
        return res.status(403).json({
          success: false,
          message:
            "Email verification required. Please verify your email before accessing this resource.",
        });
      }
      if (user.role !== "admin") {
        return res.status(403).json({
          success: false,
          message: "Admin access required",
        });
      }
      return next();
    } catch (err) {
      return res.status(500).json({
        success: false,
        message: "Failed to verify permissions",
      });
    }
  });
}

module.exports = { authRequired, optionalAuth, requireVerified, requireAdmin };
