import { z } from "zod";

export function emptyToUndefined<T extends z.ZodType>(schema: T): z.ZodPreprocess<T, unknown>;
export function emptyToUndefined(value: unknown): unknown;
export function emptyToUndefined(arg: unknown) {
  if (
    arg !== null &&
    typeof arg === "object" &&
    typeof (arg as { safeParse?: unknown }).safeParse === "function"
  ) {
    return z.preprocess((v) => (v === "" ? undefined : v), arg as z.ZodType);
  }
  return arg === "" ? undefined : arg;
}

export const envSchema = z.object({
  NODE_ENV: emptyToUndefined(z.enum(["development", "test", "production"]).default("development")),
  PORT: emptyToUndefined(z.coerce.number().int().min(1).max(65535).default(5000)),
  MONGODB_URI: emptyToUndefined(z.string().optional()),
  CORS_ORIGINS: emptyToUndefined(z.string().optional()),
  JWT_SECRET: emptyToUndefined(z.string().optional()),
  JWT_EXPIRES_IN: emptyToUndefined(z.string().optional().default("7d")),
  TRAFFSITE_API_KEY: emptyToUndefined(z.string().min(10).optional()),
  TRAFFSITE_FROM: emptyToUndefined(z.string().email().optional()),
  TRAFFSITE_FROM_NAME: emptyToUndefined(z.string().max(64).optional()),
  TRAFFSITE_DOMAIN: emptyToUndefined(z.string().min(3).optional()),
  TRAFFSITE_API_URL: emptyToUndefined(z.string().url().optional()),
  FRONTEND_URL: emptyToUndefined(z.string().url().optional()),
  ADMIN_PANEL_URL: emptyToUndefined(z.string().url().optional()),
  ADMIN_URL: emptyToUndefined(z.string().url().optional()),
  EMAIL_LOGO_URL: emptyToUndefined(z.string().url().optional()),
  EMAIL_ICON_BASE_URL: emptyToUndefined(z.string().url().optional()),
  SOCIAL_INSTAGRAM_URL: emptyToUndefined(z.string().url().optional()),
  SOCIAL_FACEBOOK_URL: emptyToUndefined(z.string().url().optional()),
  SOCIAL_PINTEREST_URL: emptyToUndefined(z.string().url().optional()),
  PASSWORD_RESET_TTL_MINUTES: emptyToUndefined(z.coerce.number().int().min(1).max(1440).optional()),
  ADMIN_EMAIL: emptyToUndefined(z.string().email().optional()),
  SUPPORT_EMAIL: emptyToUndefined(z.string().email().optional()),
  SUPPORT_PHONE: emptyToUndefined(z.string().optional()),
  ORDER_EMAILS_DISABLED: emptyToUndefined(z.enum(["0", "1"]).optional()),
  PAYMENT_PROVIDER: emptyToUndefined(z.enum(["razorpay", "stripe"]).optional()),
  PAYMENTS_ENABLED: emptyToUndefined(z.string().optional()),
  RAZORPAY_KEY_ID: emptyToUndefined(z.string().optional()),
  RAZORPAY_KEY_SECRET: emptyToUndefined(z.string().optional()),
  RAZORPAY_WEBHOOK_SECRET: emptyToUndefined(z.string().optional()),
  STRIPE_SECRET_KEY: emptyToUndefined(z.string().optional()),
  STRIPE_WEBHOOK_SECRET: emptyToUndefined(z.string().optional()),
  PROXY_SHARED_SECRET: emptyToUndefined(z.string().min(32).optional()),
  AUTHKEY_API_KEY: emptyToUndefined(z.string().min(8).optional()),
  AUTHKEY_OTP_TEMPLATE_ID: emptyToUndefined(z.string().min(1).optional()),
  OTP_HMAC_SECRET: emptyToUndefined(z.string().min(32).optional()),
  OTP_ALLOWED_COUNTRIES: emptyToUndefined(z.string().optional()),
  AUTHKEY_WA_TEMPLATE_ORDER_PLACED: emptyToUndefined(z.string().min(1).optional()),
  AUTHKEY_WA_TEMPLATE_ORDER_SHIPPED: emptyToUndefined(z.string().min(1).optional()),
  AUTHKEY_WA_TEMPLATE_ORDER_DELIVERED: emptyToUndefined(z.string().min(1).optional()),
  AUTHKEY_WA_TEMPLATE_ORDER_CANCELLED: emptyToUndefined(z.string().min(1).optional()),
  AUTHKEY_WA_TEMPLATE_PAYMENT_FAILED: emptyToUndefined(z.string().min(1).optional()),
  AUTHKEY_WA_TEMPLATE_REFUNDED: emptyToUndefined(z.string().min(1).optional()),
  DEFAULT_SHIPPING_FLAT_RATE: emptyToUndefined(z.coerce.number().min(0).optional()),
  FREE_SHIPPING_THRESHOLD: emptyToUndefined(z.coerce.number().min(0).optional()),
  DEFAULT_TAX_PERCENT: emptyToUndefined(z.coerce.number().min(0).optional()),
  CLOUDINARY_CLOUD_NAME: emptyToUndefined(z.string().optional()),
  CLOUDINARY_API_KEY: emptyToUndefined(z.string().optional()),
  CLOUDINARY_API_SECRET: emptyToUndefined(z.string().optional()),
  IMAGE_HOST_ALLOWLIST: emptyToUndefined(z.string().optional()),
  GOOGLE_CLIENT_ID: emptyToUndefined(z.string().optional()),
});

export type Env = z.infer<typeof envSchema>;

export function getEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const keys = Array.from(
      new Set(result.error.issues.map((issue) => String(issue.path[0])))
    );
    throw new Error("Invalid environment: " + keys.join(", "));
  }
  return result.data;
}

export function assertBootEnv(): Env {
  const env = getEnv();
  const missing: string[] = [];
  if (!env.MONGODB_URI) missing.push("MONGODB_URI");
  if (!env.JWT_SECRET) missing.push("JWT_SECRET");
  if (env.NODE_ENV === "production") {
    if (!env.CORS_ORIGINS) missing.push("CORS_ORIGINS");
    if (!env.FRONTEND_URL) missing.push("FRONTEND_URL");
    if (!env.PROXY_SHARED_SECRET) missing.push("PROXY_SHARED_SECRET");
  }
  if (missing.length > 0) {
    throw new Error("Missing required environment variables: " + missing.join(", "));
  }
  if (env.JWT_SECRET && env.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must be at least 32 characters");
  }
  return env;
}
