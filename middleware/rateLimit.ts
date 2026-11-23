import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import type { Request, Response } from "express";
import { clientIp } from "./clientIp";

function jsonHandler(message: string) {
  return (_req: Request, res: Response) => {
    res.status(429).json({ success: false, message });
  };
}

export function ipLimiter(opts: { windowMs: number; limit: number; message: string }) {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req: Request) => ipKeyGenerator(clientIp(req)),
    handler: jsonHandler(opts.message),
  });
}

export function emailLimiter(opts: {
  windowMs: number;
  limit: number;
  message: string;
  field?: string;
}) {
  const field = opts.field ?? "email";
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const value = body[field];
      if (typeof value === "string") {
        return "email:" + value.trim().toLowerCase();
      }
      return "ip:" + ipKeyGenerator(clientIp(req));
    },
    handler: jsonHandler(opts.message),
  });
}

const FIFTEEN_MIN = 15 * 60 * 1000;
const SIXTY_MIN = 60 * 60 * 1000;
const ONE_MIN = 60 * 1000;

export const loginIpLimiter = ipLimiter({
  windowMs: FIFTEEN_MIN,
  limit: 20,
  message: "Too many login attempts, please try again later.",
});

export const loginEmailLimiter = emailLimiter({
  windowMs: FIFTEEN_MIN,
  limit: 10,
  message: "Too many login attempts, please try again later.",
});

export const registerLimiter = ipLimiter({
  windowMs: SIXTY_MIN,
  limit: 10,
  message: "Too many sign-up attempts, please try again later.",
});

export const resetPasswordLimiter = ipLimiter({
  windowMs: SIXTY_MIN,
  limit: 10,
  message: "Too many reset attempts, please try again later.",
});

export const verifyEmailLimiter = ipLimiter({
  windowMs: FIFTEEN_MIN,
  limit: 30,
  message: "Too many verification attempts, please try again later.",
});

export const forgotPasswordLimiter = emailLimiter({
  windowMs: SIXTY_MIN,
  limit: 5,
  message: "Too many reset requests, please try again later.",
});

export const resendVerificationLimiter = emailLimiter({
  windowMs: SIXTY_MIN,
  limit: 5,
  message: "Too many verification requests, please try again later.",
});

export const orderLookupLimiter = ipLimiter({
  windowMs: FIFTEEN_MIN,
  limit: 20,
  message: "Too many lookup attempts, please try again later.",
});

export const orderPreviewLimiter = ipLimiter({
  windowMs: ONE_MIN,
  limit: 40,
  message: "Too many coupon checks, please wait a moment.",
});


export const paymentStartLimiter = ipLimiter({
  windowMs: FIFTEEN_MIN,
  limit: 30,
  message: "Too many payment attempts. Please try again later.",
});

export const contactLimiter = ipLimiter({
  windowMs: SIXTY_MIN,
  limit: 5,
  message: "Too many messages. Please try again later.",
});

export const otpRequestIpLimiter = ipLimiter({
  windowMs: SIXTY_MIN,
  limit: 10,
  message: "Too many code requests. Please try again later.",
});

export const otpVerifyIpLimiter = ipLimiter({
  windowMs: FIFTEEN_MIN,
  limit: 30,
  message: "Too many attempts. Please try again later.",
});
