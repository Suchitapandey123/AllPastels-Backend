import crypto from "node:crypto";
import net from "node:net";
import type { Request } from "express";
import { getEnv } from "../config/env";

export function clientIp(req: Request): string {
  const secret = getEnv().PROXY_SHARED_SECRET;
  const rawSecretHeader = req.headers["x-proxy-secret"];
  const rawXff = req.headers["x-forwarded-for"];

  const secretHeader =
    typeof rawSecretHeader === "string"
      ? rawSecretHeader
      : Array.isArray(rawSecretHeader)
        ? rawSecretHeader[0]
        : undefined;
  const xff =
    typeof rawXff === "string"
      ? rawXff
      : Array.isArray(rawXff)
        ? rawXff[0]
        : undefined;

  if (secret && typeof secretHeader === "string" && typeof xff === "string" && xff.length > 0) {
    const a = Buffer.from(secretHeader);
    const b = Buffer.from(secret);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      const first = xff.split(",")[0]?.trim();
      if (first && net.isIP(first)) {
        return first;
      }
    }
  }

  return req.ip ?? req.socket?.remoteAddress ?? "unknown";
}