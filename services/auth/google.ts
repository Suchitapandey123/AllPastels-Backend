import { OAuth2Client } from "google-auth-library";
import type { LoginTicket, TokenPayload } from "google-auth-library";
import { getEnv } from "../../config/env";

export type GoogleProfile = {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
};

export type GoogleVerifier = (idToken: string) => Promise<GoogleProfile>;

let override: GoogleVerifier | null = null;

export function setGoogleVerifierForTests(v: GoogleVerifier | null): void {
  override = v;
}

export function getGoogleVerifier(): GoogleVerifier {
  if (override) return override;
  return async (idToken: string): Promise<GoogleProfile> => {
    const clientId = getEnv().GOOGLE_CLIENT_ID;
    if (!clientId) {
      throw new Error("GOOGLE_NOT_CONFIGURED");
    }
    const client = new OAuth2Client(clientId);
    let ticket: LoginTicket;
    try {
      ticket = await client.verifyIdToken({ idToken, audience: clientId });
    } catch {
      throw new Error("GOOGLE_TOKEN_INVALID");
    }
    let payload: TokenPayload | undefined;
    try {
      payload = ticket.getPayload();
    } catch {
      throw new Error("GOOGLE_TOKEN_INVALID");
    }
    if (!payload) {
      throw new Error("GOOGLE_TOKEN_INVALID");
    }
    const iss = payload.iss;
    if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") {
      throw new Error("GOOGLE_TOKEN_INVALID");
    }
    const sub = payload.sub;
    if (typeof sub !== "string" || sub.length === 0) {
      throw new Error("GOOGLE_TOKEN_INVALID");
    }
    const rawEmail = payload.email;
    const email =
      typeof rawEmail === "string" && rawEmail.trim().length > 0
        ? rawEmail.toLowerCase().trim()
        : null;
    const emailVerified = payload.email_verified === true;
    const name = typeof payload.name === "string" ? payload.name : null;
    return { sub, email, emailVerified, name };
  };
}