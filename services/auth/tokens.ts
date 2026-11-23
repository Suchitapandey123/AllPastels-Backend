import jwt from "jsonwebtoken";
import { getEnv } from "../../config/env";
import type { AuthClaims } from "../../types/auth";

export const JWT_ISSUER = "allpastels-api";
export const JWT_AUDIENCE = "allpastels-app";
export const JWT_ADMIN_AUDIENCE = "allpastels-admin";
const ALG = "HS256" as const;

export class AuthConfigError extends Error {}

function secret(): string {
  const s = getEnv().JWT_SECRET;
  if (!s) {
    throw new AuthConfigError("JWT_SECRET is missing");
  }
  return s;
}

export function signAccessToken(input: {
  userId: string;
  emailVerified: boolean;
  tokenVersion: number;
  audience?: "app" | "admin";
  expiresIn?: string;
}): string {
  const aud = input.audience ?? "app";
  const jwtAudience = aud === "admin" ? JWT_ADMIN_AUDIENCE : JWT_AUDIENCE;
  return jwt.sign(
    { emailVerified: input.emailVerified, tv: input.tokenVersion },
    secret(),
    {
      algorithm: ALG,
      subject: input.userId,
      issuer: JWT_ISSUER,
      audience: jwtAudience,
      expiresIn: (input.expiresIn ?? getEnv().JWT_EXPIRES_IN) as jwt.SignOptions["expiresIn"],
    }
  );
}

export function verifyAccessToken(token: string): AuthClaims {
  let payload: unknown;
  try {
    payload = jwt.verify(token, secret(), {
      algorithms: [ALG],
      issuer: JWT_ISSUER,
      audience: [JWT_AUDIENCE, JWT_ADMIN_AUDIENCE],
    });
  } catch (err) {
    if (err instanceof AuthConfigError) {
      throw err;
    }
    throw new Error("Invalid or expired token");
  }

  if (typeof payload !== "object" || payload === null) {
    throw new Error("Invalid or expired token");
  }
  const p = payload as Record<string, unknown>;

  const sub = p.sub;
  if (typeof sub !== "string" || sub.length === 0) {
    throw new Error("Invalid or expired token");
  }
  const emailVerified = p.emailVerified;
  if (typeof emailVerified !== "boolean") {
    throw new Error("Invalid or expired token");
  }
  const tv = p.tv;
  if (typeof tv !== "number" || !Number.isInteger(tv) || tv < 0) {
    throw new Error("Invalid or expired token");
  }
  const iat = p.iat;
  const exp = p.exp;

  const audClaim = p.aud;
  let aud: "app" | "admin";
  if (audClaim === JWT_AUDIENCE) aud = "app";
  else if (audClaim === JWT_ADMIN_AUDIENCE) aud = "admin";
  else throw new Error("Invalid or expired token");

  return {
    sub,
    emailVerified,
    tv,
    aud,
    iat: typeof iat === "number" ? iat : undefined,
    exp: typeof exp === "number" ? exp : undefined,
  };
}


export function issueSession(
  user: { _id: unknown; tokenVersion?: number; isEmailVerified?: boolean; isPhoneVerified?: boolean },
  opts?: { audience?: "app" | "admin"; expiresIn?: string }
): string {
  return signAccessToken({
    userId: String(user._id),
    emailVerified: !!(user.isEmailVerified || user.isPhoneVerified),
    tokenVersion: user.tokenVersion || 0,
    ...opts,
  });
}
