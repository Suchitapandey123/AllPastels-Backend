import { parsePhoneNumberFromString } from "libphonenumber-js";
import { getEnv } from "../config/env";

export function getAllowedCountries(): string[] {
  const raw = getEnv().OTP_ALLOWED_COUNTRIES;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return ["IN"];
  }
  return raw
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter((c) => c.length > 0);
}

export function normalizePhone(raw: unknown, allowedCountries: string[] = getAllowedCountries()): string | null {
  try {
    const pn = parsePhoneNumberFromString(String(raw), "IN");
    if (!pn) return null;
    if (!pn.isValid()) return null;
    const country = pn.country;
    if (typeof country !== "string" || !allowedCountries.includes(country)) return null;
    return pn.number;
  } catch {
    return null;
  }
}

export function splitForAuthKey(e164: string): { countryCode: string; mobile: string } | null {
  try {
    const pn = parsePhoneNumberFromString(e164);
    if (!pn || !pn.isValid()) return null;
    return { countryCode: pn.countryCallingCode, mobile: pn.nationalNumber };
  } catch {
    return null;
  }
}
