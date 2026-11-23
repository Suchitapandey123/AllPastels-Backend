import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import User = require("../models/User");
import { issueSession } from "../services/auth/tokens";
import { getGoogleVerifier, type GoogleProfile } from "../services/auth/google";
import { loginIpLimiter } from "../middleware/rateLimit";

const router = Router();

const bodySchema = z.object({
  idToken: z.string().min(20).max(4096),
});

router.post("/google", loginIpLimiter, async (req: Request, res: Response) => {
  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ success: false, message: "Google sign-in failed" });
  }
  const idToken = parsed.data.idToken;

  let profile: GoogleProfile;
  try {
    const verifier = getGoogleVerifier();
    profile = await verifier(idToken);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "GOOGLE_NOT_CONFIGURED") {
      return res.status(503).json({ success: false, message: "Google sign-in is not configured" });
    }
    return res.status(401).json({ success: false, message: "Google sign-in failed" });
  }

  const sub = profile.sub;

  try {
    // a) existing google user
    const user = await User.findOne({ googleId: sub }).select("+googleId +tokenVersion");
    if (user) {
      const u = user as { _id: unknown; name: unknown; email: unknown; isEmailVerified?: boolean; tokenVersion?: number };
      const token = issueSession(u);
      return res.json({
        success: true,
        data: { id: u._id, name: u.name, email: u.email, isEmailVerified: !!u.isEmailVerified },
        token,
      });
    }

    const email = profile.email;

    // b/c) existing email user
    if (email) {
      const existing = await User.findOne({ email }).select("+googleId +tokenVersion +authProviders");
      if (existing) {
        if (profile.emailVerified) {
          const eu = existing as {
            _id: unknown;
            name: unknown;
            email: unknown;
            isEmailVerified?: boolean;
            tokenVersion?: number;
            googleId?: string;
            authProviders?: string[];
            save: () => Promise<unknown>;
          };
          eu.googleId = sub;
          const providers = Array.isArray(eu.authProviders) ? eu.authProviders : [];
          if (!providers.includes("google")) providers.push("google");
          eu.authProviders = providers;
          eu.isEmailVerified = true;
          await eu.save();
          const token = issueSession(eu);
          return res.json({
            success: true,
            data: { id: eu._id, name: eu.name, email: eu.email, isEmailVerified: true },
            token,
          });
        }
        // c) unverified
        return res.status(409).json({
          success: false,
          message: "Please sign in with your password, then link Google from your account.",
        });
      }
    }

    // d) create — only with a Google-verified email: an account needs an
    // email or a phone, and an unverified address is never trusted.
    if (!profile.emailVerified || !email) {
      return res.status(401).json({
        success: false,
        message: "Please use a Google account with a verified email, or sign up with your phone.",
      });
    }
    const name =
      profile.name && profile.name.trim().length > 0
        ? profile.name.trim()
        : email
        ? email.split("@")[0] || "AllPastels shopper"
        : "AllPastels shopper";
    // ensure fallback
    const finalName = name && name.length > 0 ? name : "AllPastels shopper";

    try {
      const created = await User.create({
        name: finalName,
        email: profile.emailVerified && email ? email : undefined,
        googleId: sub,
        authProviders: ["google"],
        isEmailVerified: profile.emailVerified,
      });
      const cu = created as { _id: unknown; name: unknown; email: unknown; isEmailVerified?: boolean; tokenVersion?: number };
      const token = issueSession(cu);
      return res.json({
        success: true,
        data: { id: cu._id, name: cu.name, email: cu.email, isEmailVerified: !!cu.isEmailVerified },
        token,
      });
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code === 11000) {
        return res.status(409).json({ success: false, message: "Google sign-in failed" });
      }
      throw err;
    }
  } catch {
    return res.status(500).json({ success: false, message: "Google sign-in failed" });
  }
});

export = router;
