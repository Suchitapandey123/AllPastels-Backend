import { getEnv } from "../../config/env";
import type { ProviderName } from "./types";

const KNOWN: ProviderName[] = ["razorpay", "stripe"];

export function enabledProviders(): ProviderName[] {
  const env = getEnv();
  const raw = env.PAYMENTS_ENABLED;
  const list = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const filtered = list.filter((p): p is ProviderName =>
    KNOWN.includes(p as ProviderName)
  );
  return filtered.length ? filtered : ["razorpay"];
}

export function defaultProvider(): ProviderName {
  const env = getEnv();
  const p = env.PAYMENT_PROVIDER as string | undefined;
  const enabled = enabledProviders();
  if (p && enabled.includes(p as ProviderName)) {
    return p as ProviderName;
  }
  return enabled[0] as ProviderName;
}

export function toMinor(total: number): number {
  return Math.round(total * 100);
}
