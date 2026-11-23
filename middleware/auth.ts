import type { Response, NextFunction, Request } from "express";
import { AuthConfigError, verifyAccessToken } from "../services/auth/tokens";
import type { AuthClaims } from "../types/auth";
import User = require("../models/User");

type SessionResult =
  | { ok: true; claims: AuthClaims }
  | { ok: false; status: 401 | 500 | 503; message: string };

async function resolveSession(token: string): Promise<SessionResult> {
  let claims: AuthClaims;
  try {
    claims = verifyAccessToken(token);
  } catch (err) {
    if (err instanceof AuthConfigError) {
      return {
        ok: false,
        status: 503,
        message: "Auth is not configured. JWT_SECRET is missing.",
      };
    }
    return { ok: false, status: 401, message: "Invalid or expired token" };
  }

  try {
    const user = await User.findById(claims.sub).select("+tokenVersion");
    if (!user) {
      return { ok: false, status: 401, message: "Invalid or expired token" };
    }
    const tv = (user as { tokenVersion?: number }).tokenVersion ?? 0;
    if (tv !== claims.tv) {
      return { ok: false, status: 401, message: "Invalid or expired token" };
    }
  } catch {
    return { ok: false, status: 500, message: "Failed to verify session" };
  }

  return { ok: true, claims };
}

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    return null;
  }
  return token;
}

export async function authRequired(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = bearerToken(req);
  if (!token) {
    res.status(401).json({
      success: false,
      message: "Authorization token required",
    });
    return;
  }

  const result = await resolveSession(token);
  if (!result.ok) {
    res.status(result.status).json({
      success: false,
      message: result.message,
    });
    return;
  }

  req.user = result.claims;
  next();
}

export function requireVerified(req: Request, res: Response, next: NextFunction) {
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

export async function optionalAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = bearerToken(req);
  if (!token) {
    next();
    return;
  }

  const result = await resolveSession(token);
  if (!result.ok) {
    res.status(result.status).json({
      success: false,
      message: result.message,
    });
    return;
  }

  req.user = result.claims;
  next();
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  return authRequired(req, res, async () => {
    if (req.user?.aud !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Admin session required",
      });
    }
    try {
      const user = await User.findById(req.user!.sub).select("+role +isEmailVerified");
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "User account not found",
        });
      }
      const u = user as { isEmailVerified?: boolean; role?: string };
      if (!u.isEmailVerified) {
        return res.status(403).json({
          success: false,
          message:
            "Email verification required. Please verify your email before accessing this resource.",
        });
      }
      if (u.role !== "admin") {
        return res.status(403).json({
          success: false,
          message: "Admin access required",
        });
      }
      return next();
    } catch {
      return res.status(500).json({
        success: false,
        message: "Failed to verify permissions",
      });
    }
  });
}
