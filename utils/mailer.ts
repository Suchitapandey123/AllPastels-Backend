import { signOrderLookup } from "./orderLookupToken";
import { getEnv } from "../config/env";
import { sendEmail, EmailSendError } from "../services/email/traffsite";
import { renderEmail, renderText, escapeHtml } from "../services/email/layout";
import crypto from "node:crypto";

export { escapeHtml } from "../services/email/layout";

/**
 * Transactional email infrastructure.
 *
 * SMTP credentials are read exclusively from the environment. Nothing here is
 * ever exposed to the storefront bundle. Order notifications degrade
 * gracefully: a transport failure returns `{ sent: false }` instead of
 * throwing, so a successfully created order is never rolled back or lost.
 */

export type MailAddress = {
  fullName?: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  phone?: string;
};

export type MailOrderItem = {
  name?: string;
  image?: string;
  size?: string;
  quantity?: number | string;
  lineTotal?: number | string;
};

export type MailOrder = {
  orderNumber?: string;
  customerEmail?: string;
  customerName?: string;
  createdAt?: unknown;
  status?: string;
  subtotal?: number | string;
  discount?: number | string;
  coupon?: { code?: string } | null;
  shipping?: number | string;
  tax?: number | string;
  total?: number | string;
  paymentMethod?: string;
  paymentStatus?: string;
  paymentReference?: string;
  shippingAddress?: MailAddress | null;
  statusHistory?: { status?: string; note?: string; at?: unknown }[];
};

const STATUS_LABELS: Record<string, string> = {
  placed: "Pending",
  confirmed: "Confirmed",
  processing: "Processing",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
  payment_failed: "Payment Failed",
  refunded: "Refunded",
};

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cod: "Cash on Delivery",
  online: "Online Payment",
};

const PAYMENT_STATUS_LABELS: Record<string, string> = {
  pending: "Pending",
  paid: "Paid",
  failed: "Failed",
  refunded: "Refunded",
};

export function isEmailConfigured(): boolean {
  const env = getEnv();
  return Boolean(
    env.TRAFFSITE_API_KEY &&
      env.TRAFFSITE_FROM &&
      env.TRAFFSITE_DOMAIN &&
      env.FRONTEND_URL
  );
}

function siteOrigin(): string {
  return String(getEnv().FRONTEND_URL || "").replace(/\/+$/, "");
}

function adminOrigin(): string {
  const env = getEnv();
  const raw = env.ADMIN_PANEL_URL || env.ADMIN_URL || "";
  return String(raw).replace(/\/+$/, "");
}

export function buildVerificationLink(rawToken: unknown): string {
  return `${siteOrigin()}/verify-email?token=${encodeURIComponent(String(rawToken))}`;
}

export function buildPasswordResetLink(rawToken: unknown): string {
  return `${siteOrigin()}/reset-password?token=${encodeURIComponent(String(rawToken))}`;
}

export function buildOrderLink(orderNumber: unknown, customerEmail: unknown): string {
  const base = `${siteOrigin()}/orders/${encodeURIComponent(String(orderNumber))}`;
  if (customerEmail) {
    const token = signOrderLookup(String(orderNumber), String(customerEmail));
    if (token) {
      return `${base}?t=${encodeURIComponent(token)}`;
    }
  }
  return base;
}

export function buildAdminOrderLink(orderNumber: unknown): string {
  const base = adminOrigin();
  return base ? `${base}/orders/${encodeURIComponent(String(orderNumber))}` : "";
}

export function formatMoney(value: unknown): string {
  const amount = Number(value);
  return `₹${(Number.isFinite(amount) ? amount : 0).toLocaleString("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export function formatDate(value: unknown): string {
  const date = value ? new Date(value as string | number | Date) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function statusLabel(status: unknown): string {
  return STATUS_LABELS[status as string] || (status as string) || "Pending";
}

export function paymentMethodLabel(method: unknown): string {
  return PAYMENT_METHOD_LABELS[method as string] || "Cash on Delivery";
}

export function paymentStatusLabel(status: unknown): string {
  return PAYMENT_STATUS_LABELS[status as string] || (status as string) || "Pending";
}

export function addressLines(address: MailAddress | null | undefined): string[] {
  if (!address) return [];
  return [
    address.fullName,
    address.line1,
    address.line2,
    [address.city, address.state, address.postalCode].filter(Boolean).join(", "),
    address.country,
    address.phone ? `Phone: ${address.phone}` : "",
  ].filter(Boolean) as string[];
}

function orderSummaryTable(order: MailOrder, items: MailOrderItem[] | null | undefined, _options?: { admin?: boolean }): string {
  void _options;
  const rows = (items || [])
    .map((item) => {
      const image = item.image
        ? `<img src="${escapeHtml(item.image)}" alt="" width="48" height="62" style="width:48px;height:62px;object-fit:cover;border:1px solid #dce3d1;display:block;" />`
        : "";
      const meta = [
        item.size ? `Size: ${escapeHtml(item.size)}` : "",
        `Qty: ${escapeHtml(item.quantity)}`,
      ]
        .filter(Boolean)
        .join(" &middot; ");
      return `<tr>
        <td style="padding:10px 0;border-bottom:1px solid #e8ede0;width:58px;vertical-align:top;">${image}</td>
        <td style="padding:10px 10px 10px 12px;border-bottom:1px solid #e8ede0;font-size:13px;color:#29301d;vertical-align:top;">
          <div style="font-weight:bold;">${escapeHtml(item.name)}</div>
          <div style="margin-top:3px;font-size:12px;color:#7a9157;">${meta}</div>
        </td>
        <td style="padding:10px 0;border-bottom:1px solid #e8ede0;font-size:13px;text-align:right;color:#29301d;vertical-align:top;">${escapeHtml(formatMoney(item.lineTotal))}</td>
      </tr>`;
    })
    .join("");

  const totals = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:13px;color:#51613a;">
      <tr><td style="padding:3px 0;">Subtotal</td><td style="text-align:right;">${escapeHtml(formatMoney(order.subtotal))}</td></tr>
      ${
        Number(order.discount) > 0
          ? `<tr><td style="padding:3px 0;">Discount${order.coupon ? ` (${escapeHtml(order.coupon.code)})` : ""}</td><td style="text-align:right;">−${escapeHtml(formatMoney(order.discount))}</td></tr>`
          : ""
      }
      <tr><td style="padding:3px 0;">Shipping</td><td style="text-align:right;">${Number(order.shipping) === 0 ? "Free" : escapeHtml(formatMoney(order.shipping))}</td></tr>
      <tr><td style="padding:3px 0;">Tax</td><td style="text-align:right;">${escapeHtml(formatMoney(order.tax))}</td></tr>
      <tr>
        <td style="padding:10px 0 0;border-top:1px solid #dce3d1;font-weight:bold;color:#29301d;">Total</td>
        <td style="padding:10px 0 0;border-top:1px solid #dce3d1;text-align:right;font-weight:bold;font-size:16px;color:#29301d;">${escapeHtml(formatMoney(order.total))}</td>
      </tr>
    </table>`;

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>${totals}`;
}

function detailsBox(order: MailOrder, { admin = false }: { admin?: boolean } = {}): string {
  const lines = addressLines(order.shippingAddress);
  const payment = `${paymentMethodLabel(order.paymentMethod)} &middot; Payment ${escapeHtml(paymentStatusLabel(order.paymentStatus))}`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;font-size:13px;color:#51613a;">
    <tr>
      <td style="width:50%;vertical-align:top;padding-right:12px;">
        <div style="font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#7a9157;margin-bottom:6px;">Shipping address</div>
        ${
          lines.length
            ? lines.map((line) => `<div>${escapeHtml(line)}</div>`).join("")
            : "<div>No shipping address supplied.</div>"
        }
      </td>
      <td style="width:50%;vertical-align:top;padding-left:12px;">
        <div style="font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#7a9157;margin-bottom:6px;">Payment</div>
        <div>${payment}</div>
        ${
          admin && order.customerName
            ? `<div style="margin-top:10px;"><strong>Customer:</strong> ${escapeHtml(order.customerName)}</div>`
            : ""
        }
        ${
          admin && order.customerEmail
            ? `<div><strong>Email:</strong> ${escapeHtml(order.customerEmail)}</div>`
            : ""
        }
      </td>
    </tr>
  </table>`;
}

export function buildOrderConfirmationEmail({ order, items, customerName }: { order: MailOrder; items?: MailOrderItem[] | null; customerName?: unknown }): { subject: string; html: string; text: string } {
  const link = buildOrderLink(order.orderNumber, order.customerEmail);
  const firstName = String(customerName || order.customerName || "").split(" ")[0];
  const subtitle = `Thank you${firstName ? `, ${escapeHtml(firstName)}` : ""}! We have received your order and will let you know when it ships.`;
  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
      <tr><td><strong style="color:#29301d;">Order number:</strong> ${escapeHtml(order.orderNumber)}</td></tr>
      <tr><td><strong style="color:#29301d;">Order date:</strong> ${escapeHtml(formatDate(order.createdAt))}</td></tr>
      <tr><td><strong style="color:#29301d;">Status:</strong> ${escapeHtml(statusLabel(order.status))}</td></tr>
    </table>
    ${orderSummaryTable(order, items)}
    ${detailsBox(order)}`;
  return {
    subject: `Order ${order.orderNumber} confirmed — AllPastels`,
    html: renderEmail({
      preheader: `Order ${order.orderNumber} is confirmed — total ${formatMoney(order.total)}`,
      title: "Your order is confirmed",
      subtitleHtml: subtitle,
      bodyHtml: body,
      cta: { label: "View your order", url: link },
    }),
    text: renderText({
      greeting: `Hi${firstName ? ` ${firstName}` : ""},`,
      lines: [
        `Your AllPastels order ${order.orderNumber} has been received.`,
        `Order date: ${formatDate(order.createdAt)}`,
        `Status: ${statusLabel(order.status)}`,
        `Total: ${formatMoney(order.total)}`,
        `Payment: ${paymentMethodLabel(order.paymentMethod)} (${paymentStatusLabel(order.paymentStatus)})`,
      ],
      cta: { label: "View your order", url: link },
    }),
  };
}

export function buildAdminOrderEmail({ order, items }: { order: MailOrder; items?: MailOrderItem[] | null }): { subject: string; html: string; text: string } {
  const link = buildAdminOrderLink(order.orderNumber);
  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
      <tr><td><strong style="color:#29301d;">Order number:</strong> ${escapeHtml(order.orderNumber)}</td></tr>
      <tr><td><strong style="color:#29301d;">Order date:</strong> ${escapeHtml(formatDate(order.createdAt))}</td></tr>
      <tr><td><strong style="color:#29301d;">Order value:</strong> ${escapeHtml(formatMoney(order.total))}</td></tr>
      <tr><td><strong style="color:#29301d;">Payment method:</strong> ${escapeHtml(paymentMethodLabel(order.paymentMethod))} (${escapeHtml(paymentStatusLabel(order.paymentStatus))})</td></tr>
      <tr><td><strong style="color:#29301d;">Customer:</strong> ${escapeHtml(order.customerName || order.shippingAddress?.fullName || "Guest")}</td></tr>
      <tr><td><strong style="color:#29301d;">Email:</strong> ${escapeHtml(order.customerEmail || "Not supplied")}</td></tr>
    </table>
    ${orderSummaryTable(order, items, { admin: true })}
    ${detailsBox(order, { admin: true })}`;
  return {
    subject: `New order ${order.orderNumber} — ${formatMoney(order.total)}`,
    html: renderEmail({
      preheader: `New order ${order.orderNumber} — ${formatMoney(order.total)}`,
      title: "New order received",
      subtitleHtml: "A new order was placed on the storefront.",
      bodyHtml: body,
      cta: link ? { label: "Open in admin panel", url: link } : undefined,
    }),
    text: renderText({
      lines: [
        `New AllPastels order ${order.orderNumber}`,
        `Value: ${formatMoney(order.total)}`,
        `Customer: ${order.customerName || "Guest"} <${order.customerEmail || "no email"}>`,
        `Payment: ${paymentMethodLabel(order.paymentMethod)} (${paymentStatusLabel(order.paymentStatus)})`,
        ...(link ? [`Open in admin: ${link}`] : []),
      ],
    }),
  };
}

export function buildOrderStatusEmail({ order, items, status, previousStatus }: { order: MailOrder; items?: MailOrderItem[] | null; status: unknown; previousStatus: unknown }): { subject: string; html: string; text: string } {
  const link = buildOrderLink(order.orderNumber, order.customerEmail);
  const label = statusLabel(status);
  const headline =
    status === "shipped"
      ? "Your order is on its way"
      : status === "delivered"
        ? "Your order has been delivered"
        : status === "cancelled"
          ? "Your order was cancelled"
          : status === "refunded"
            ? "Your refund is confirmed"
            : status === "payment_failed"
              ? "We could not verify your payment"
              : `Your order is now ${label.toLowerCase()}`;
  const subtitle =
    status === "cancelled"
      ? "If this was not expected, please contact our support team."
      : status === "payment_failed"
        ? "No payment was captured. Please contact support if you need help placing a new order."
        : status === "refunded"
          ? "Your refund has been processed. Bank timelines may vary."
          : "You can follow every step of your order from the link below.";

  const history = Array.isArray(order.statusHistory) ? order.statusHistory : [];
  const latest = history.length ? history[history.length - 1] : undefined;
  let noteHtml = "";
  let noteLine = "";
  if (latest && latest.status === status && latest.note) {
    const escaped = escapeHtml(latest.note);
    noteHtml = `<div style="margin:0 0 20px;padding:12px 14px;background:#f3f6f0;border:1px solid #dce3d1;font-size:13px;color:#29301d;"><strong>Note from AllPastels:</strong> ${escaped}</div>`;
    noteLine = `Note from AllPastels: ${latest.note}`;
  }

  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
      <tr><td><strong style="color:#29301d;">Order number:</strong> ${escapeHtml(order.orderNumber)}</td></tr>
      <tr><td><strong style="color:#29301d;">Previous status:</strong> ${escapeHtml(statusLabel(previousStatus))}</td></tr>
      <tr><td><strong style="color:#29301d;">New status:</strong> ${escapeHtml(label)}</td></tr>
      <tr><td><strong style="color:#29301d;">Total:</strong> ${escapeHtml(formatMoney(order.total))}</td></tr>
    </table>
    ${noteHtml}
    ${orderSummaryTable(order, items)}
    ${detailsBox(order)}`;
  const textLines = [
    `Order ${order.orderNumber} is now ${label}.`,
    `Total: ${formatMoney(order.total)}`,
  ];
  if (noteLine) textLines.push(noteLine);
  return {
    subject: `${headline} — ${order.orderNumber}`,
    html: renderEmail({
      preheader: headline,
      title: headline,
      subtitleHtml: subtitle,
      bodyHtml: body,
      cta: { label: "Track your order", url: link },
    }),
    text: renderText({
      greeting: "Hi,",
      lines: textLines,
      cta: { label: "Track your order", url: link },
    }),
  };
}

async function sendMail(options: { to?: string; subject: string; html: string; text: string; idempotencyKey: string; kind?: "order" | "other" }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const { to, subject, html, text, idempotencyKey } = options;
  const kind = options.kind ?? "order";
  const env = getEnv();
  if (kind === "order" && env.ORDER_EMAILS_DISABLED === "1") {
    return { sent: false, skipped: true, reason: "order_emails_disabled" };
  }
  if (!isEmailConfigured()) {
    return { sent: false, skipped: true, reason: "email_not_configured" };
  }
  if (!to) {
    return { sent: false, skipped: true, reason: "missing_recipient" };
  }
  try {
    await sendEmail({
      to: String(to),
      subject,
      html,
      text,
      idempotencyKey,
    });
    return { sent: true };
  } catch (err) {
    if (err instanceof EmailSendError) {
      console.error("[mailer] delivery failed:", err.code, err.requestId ?? "");
      return { sent: false, error: err.code };
    }
    console.error("[mailer] delivery failed:", "UNKNOWN_ERROR", "");
    return { sent: false, error: "UNKNOWN_ERROR" };
  }
}

function sha256hex(value: unknown): string {
  return crypto.createHash("sha256").update(String(value ?? "")).digest("hex");
}

// Sends the verification email. Never logs the token or link.
export async function sendVerificationEmail({ to, name, rawToken }: { to: string; name: unknown; rawToken: unknown }): Promise<{ sent: true }> {
  const link = buildVerificationLink(rawToken);
  const html = renderEmail({
    preheader: "Confirm your email to finish setting up your account.",
    title: "Verify your email",
    subtitleHtml: `Hi ${escapeHtml(name)},`,
    bodyHtml: `<p style="font-size:14px;line-height:1.6;color:#51613a;">Please verify your email by clicking the link below (expires in 24 hours):</p><p style="font-size:14px;line-height:1.6;color:#51613a;">If you did not create this account, you can ignore this email.</p>`,
    cta: { label: "Verify my email", url: link },
  });
  const text = renderText({
    greeting: `Hi ${name},`,
    lines: [
      "Please verify your email by opening this link (expires in 24 hours):",
      "If you did not create this account, you can ignore this email.",
    ],
    cta: { label: "Verify my email", url: link },
  });
  await sendEmail({
    to,
    subject: "Verify your AllPastels email",
    text,
    html,
    idempotencyKey: `verify-${sha256hex(rawToken).slice(0, 24)}`,
  });
  return { sent: true };
}

// Sends the password-reset email. Never logs the token or link.
export async function sendPasswordResetEmail({ to, name, rawToken, expiresInMinutes = 15 }: { to: string; name: unknown; rawToken: unknown; expiresInMinutes?: number }): Promise<{ sent: true }> {
  const link = buildPasswordResetLink(rawToken);
  const html = renderEmail({
    preheader: `Use this link within ${expiresInMinutes} minutes to choose a new password.`,
    title: "Reset your password",
    subtitleHtml: `Hi ${escapeHtml(name)},`,
    bodyHtml: `<p style="font-size:14px;line-height:1.6;color:#51613a;">We received a request to reset your AllPastels password. Click the link below to choose a new one (expires in ${expiresInMinutes} minutes):</p><p style="font-size:14px;line-height:1.6;color:#51613a;">If you did not request this, you can ignore this email — your password will stay the same.</p>`,
    cta: { label: "Reset my password", url: link },
  });
  const text = renderText({
    greeting: `Hi ${name},`,
    lines: [
      `We received a request to reset your AllPastels password. Open this link to choose a new one (expires in ${expiresInMinutes} minutes):`,
      "If you did not request this, you can ignore this email — your password will stay the same.",
    ],
    cta: { label: "Reset my password", url: link },
  });
  await sendEmail({
    to,
    subject: "Reset your AllPastels password",
    text,
    html,
    idempotencyKey: `reset-${sha256hex(rawToken).slice(0, 24)}`,
  });
  return { sent: true };
}

export async function sendOrderConfirmationEmail({ order, items, customerName, to }: { order: MailOrder; items?: MailOrderItem[] | null; customerName?: unknown; to?: string }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const message = buildOrderConfirmationEmail({ order, items, customerName });
  return sendMail({ to: to || order.customerEmail, ...message, idempotencyKey: `order-confirm-${order.orderNumber}` });
}

export async function sendAdminOrderEmail({ order, items }: { order: MailOrder; items?: MailOrderItem[] | null }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const adminEmail = getEnv().ADMIN_EMAIL;
  if (!adminEmail) {
    return { sent: false, skipped: true, reason: "admin_email_not_configured" };
  }
  const message = buildAdminOrderEmail({ order, items });
  return sendMail({ to: adminEmail, ...message, idempotencyKey: `order-admin-${order.orderNumber}` });
}

export async function sendOrderStatusEmail({ order, items, status, previousStatus, to }: { order: MailOrder; items?: MailOrderItem[] | null; status: unknown; previousStatus: unknown; to?: string }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const message = buildOrderStatusEmail({ order, items, status, previousStatus });
  return sendMail({ to: to || order.customerEmail, ...message, idempotencyKey: `order-status-${order.orderNumber}-${status}` });
}



// ---------------------------------------------------------------------------
// Password changed
// ---------------------------------------------------------------------------

export function buildPasswordChangedEmail({ name, at }: { name: unknown; at?: unknown }): { subject: string; html: string; text: string } {
  const when = at ? new Date(at as string | number | Date) : new Date();
  const dateStr = formatDate(when);
  const body = `
    <p style="font-size:14px;line-height:1.6;color:#51613a;">Your password was changed on ${escapeHtml(dateStr)}. You have been signed out on other devices.</p>
    <p style="font-size:14px;line-height:1.6;color:#51613a;">If this wasn't you, reset your password now and contact us.</p>`;
  return {
    subject: "Your AllPastels password was changed",
    html: renderEmail({
      preheader: "Your AllPastels password was changed.",
      title: "Password changed",
      subtitleHtml: `Hi ${escapeHtml(name)},`,
      bodyHtml: body,
      cta: { label: "Reset password", url: `${siteOrigin()}/forgot-password` },
    }),
    text: renderText({
      greeting: `Hi ${name},`,
      lines: [
        `Your password was changed on ${dateStr}. You have been signed out on other devices.`,
        "If this wasn't you, reset your password now and contact us.",
      ],
      cta: { label: "Reset password", url: `${siteOrigin()}/forgot-password` },
    }),
  };
}

export async function sendPasswordChangedEmail({ to, name, at, userId }: { to?: string; name: unknown; at: unknown; userId: unknown }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const message = buildPasswordChangedEmail({ name, at });
  const when = at ? new Date(at as string | number | Date) : new Date();
  return sendMail({ to: to || "", ...message, idempotencyKey: `pwchanged-${userId}-${when.getTime()}` });
}

// ---------------------------------------------------------------------------
// Welcome
// ---------------------------------------------------------------------------

export function buildWelcomeEmail({ name }: { name: unknown }): { subject: string; html: string; text: string } {
  const firstName = String(name || "").split(" ")[0];
  const body = `<p style="font-size:14px;line-height:1.6;color:#51613a;">Thanks for verifying your email. Start exploring our collection and find something you love.</p>`;
  return {
    subject: "Welcome to AllPastels",
    html: renderEmail({
      preheader: "Welcome to AllPastels.",
      title: `Welcome, ${firstName}`,
      subtitleHtml: `Hi ${escapeHtml(firstName)},`,
      bodyHtml: body,
      cta: { label: "Start shopping", url: siteOrigin() },
    }),
    text: renderText({
      greeting: `Hi ${firstName},`,
      lines: ["Thanks for verifying your email. Start exploring our collection and find something you love."],
      cta: { label: "Start shopping", url: siteOrigin() },
    }),
  };
}

export async function sendWelcomeEmail({ to, name, userId }: { to?: string; name: unknown; userId: unknown }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const message = buildWelcomeEmail({ name });
  return sendMail({ to: to || "", ...message, idempotencyKey: `welcome-${userId}` });
}

// ---------------------------------------------------------------------------
// Admin login alert
// ---------------------------------------------------------------------------

export function buildAdminLoginAlertEmail({ name, email, at, ip }: { name: unknown; email: unknown; at: unknown; ip: unknown }): { subject: string; html: string; text: string } {
  const when = at ? new Date(at as string | number | Date) : new Date();
  const dateStr = formatDate(when);
  const table = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
    <tr><td><strong style="color:#29301d;">Admin:</strong> ${escapeHtml(name)}</td></tr>
    <tr><td><strong style="color:#29301d;">Email:</strong> ${escapeHtml(email)}</td></tr>
    <tr><td><strong style="color:#29301d;">Time:</strong> ${escapeHtml(dateStr)}</td></tr>
    <tr><td><strong style="color:#29301d;">IP:</strong> ${escapeHtml(ip)}</td></tr>
  </table>`;
  const body = `${table}<p style="font-size:14px;line-height:1.6;color:#51613a;">If this wasn't you, change the password and sign out other sessions.</p>`;
  return {
    subject: "Admin sign-in — AllPastels",
    html: renderEmail({
      preheader: "Admin sign-in on AllPastels.",
      title: "Admin sign-in",
      bodyHtml: body,
    }),
    text: renderText({
      lines: [
        `Admin: ${name}`,
        `Email: ${email}`,
        `Time: ${dateStr}`,
        `IP: ${ip}`,
        "If this wasn't you, change the password and sign out other sessions.",
      ],
    }),
  };
}

export async function sendAdminLoginAlertEmail({ to, name, email, at, ip, userId }: { to?: string; name: unknown; email: unknown; at: unknown; ip: unknown; userId?: unknown }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const env = getEnv();
  const recipient = to || env.ADMIN_EMAIL;
  if (!recipient) {
    return { sent: false, skipped: true, reason: "admin_email_not_configured" };
  }
  const message = buildAdminLoginAlertEmail({ name, email, at, ip });
  const when = at ? new Date(at as string | number | Date) : new Date();
  const id = userId !== undefined ? userId : email;
  return sendMail({ to: recipient, ...message, idempotencyKey: `adminlogin-${id}-${when.getTime()}` });
}

// ---------------------------------------------------------------------------
// Payment received
// ---------------------------------------------------------------------------

export function buildPaymentReceivedEmail({ order, items }: { order: MailOrder; items?: MailOrderItem[] | null }): { subject: string; html: string; text: string } {
  const orderNumber = order.orderNumber;
  const link = buildOrderLink(orderNumber, order.customerEmail);
  const ref = order.paymentReference;
  const infoTable = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
    <tr><td><strong style="color:#29301d;">Amount:</strong> ${escapeHtml(formatMoney(order.total))}</td></tr>
    <tr><td><strong style="color:#29301d;">Method:</strong> ${escapeHtml(paymentMethodLabel(order.paymentMethod))}</td></tr>
    ${ref ? `<tr><td><strong style="color:#29301d;">Payment reference:</strong> ${escapeHtml(ref)}</td></tr>` : ""}
  </table>`;
  const body = `
    ${infoTable}
    ${orderSummaryTable(order, items)}
    ${detailsBox(order)}`;
  return {
    subject: `Payment received — ${orderNumber}`,
    html: renderEmail({
      preheader: `Payment received for order ${orderNumber}.`,
      title: "Payment received",
      subtitleHtml: "Your payment has been received and your order is being processed.",
      bodyHtml: body,
      cta: { label: "View your order", url: link },
    }),
    text: renderText({
      greeting: "Hi,",
      lines: [
        `Payment received for order ${orderNumber}.`,
        `Amount: ${formatMoney(order.total)}`,
        `Method: ${paymentMethodLabel(order.paymentMethod)}`,
        ...(ref ? [`Payment reference: ${ref}`] : []),
      ],
      cta: { label: "View your order", url: link },
    }),
  };
}

export function buildPaymentRetryEmail({ order }: { order: MailOrder }): { subject: string; html: string; text: string } {
  const orderNumber = order.orderNumber;
  const link = buildOrderLink(orderNumber, order.customerEmail);
  const body = `<p style="margin:0 0 16px;font-size:14px;color:#51613a;">Your payment for order ${escapeHtml(orderNumber)} didn't go through. You can try again using the link below.</p>`;
  return {
    subject: `Your payment didn't go through — ${orderNumber}`,
    html: renderEmail({
      preheader: `Your payment didn't go through — ${orderNumber}.`,
      title: "Payment didn't go through",
      subtitleHtml: "Please try your payment again.",
      bodyHtml: body,
      cta: { label: "Try payment again", url: link },
    }),
    text: renderText({
      greeting: "Hi,",
      lines: [`Your payment for order ${orderNumber} didn't go through.`, "Please try your payment again."],
      cta: { label: "Try payment again", url: link },
    }),
  };
}

export async function sendPaymentRetryEmail({ order, to, eventId }: { order: MailOrder; to?: string; eventId: string }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const message = buildPaymentRetryEmail({ order });
  return sendMail({ to: to || order.customerEmail || "", ...message, idempotencyKey: `payment-retry-${order.orderNumber}-${eventId}` });
}

export async function sendPaymentReceivedEmail({ order, items, to }: { order: MailOrder; items?: MailOrderItem[] | null; to?: string }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const message = buildPaymentReceivedEmail({ order, items });
  return sendMail({ to: to || order.customerEmail || "", ...message, idempotencyKey: `payment-ok-${order.orderNumber}` });
}

// ---------------------------------------------------------------------------
// Admin order event
// ---------------------------------------------------------------------------

export type AdminOrderEvent = "cancelledByCustomer" | "paymentReceived" | "paymentFailed" | "refunded";

const ADMIN_EVENT_SUBJECTS: Record<AdminOrderEvent, (n: unknown) => string> = {
  cancelledByCustomer: (n) => `Order ${n} cancelled by customer`,
  paymentReceived: (n) => `Payment received — ${n}`,
  paymentFailed: (n) => `Payment failed — ${n}`,
  refunded: (n) => `Order ${n} refunded`,
};

const ADMIN_EVENT_TITLES: Record<AdminOrderEvent, string> = {
  cancelledByCustomer: "Order cancelled by customer",
  paymentReceived: "Payment received",
  paymentFailed: "Payment failed",
  refunded: "Order refunded",
};

export function buildAdminOrderEventEmail({ order, event }: { order: MailOrder; event: AdminOrderEvent }): { subject: string; html: string; text: string } {
  const n = order.orderNumber;
  const link = buildAdminOrderLink(n);
  const body = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
    <tr><td><strong style="color:#29301d;">Order number:</strong> ${escapeHtml(n)}</td></tr>
    <tr><td><strong style="color:#29301d;">Customer:</strong> ${escapeHtml(order.customerName || "Guest")}</td></tr>
    <tr><td><strong style="color:#29301d;">Email:</strong> ${escapeHtml(order.customerEmail || "Not supplied")}</td></tr>
    <tr><td><strong style="color:#29301d;">Total:</strong> ${escapeHtml(formatMoney(order.total))}</td></tr>
    <tr><td><strong style="color:#29301d;">Status:</strong> ${escapeHtml(statusLabel(order.status))}</td></tr>
    <tr><td><strong style="color:#29301d;">Payment:</strong> ${escapeHtml(paymentMethodLabel(order.paymentMethod))} (${escapeHtml(paymentStatusLabel(order.paymentStatus))})</td></tr>
  </table>`;
  return {
    subject: ADMIN_EVENT_SUBJECTS[event](n),
    html: renderEmail({
      preheader: ADMIN_EVENT_SUBJECTS[event](n),
      title: ADMIN_EVENT_TITLES[event],
      bodyHtml: body,
      cta: link ? { label: "Open in admin", url: link } : undefined,
    }),
    text: renderText({
      lines: [
        `Order ${n}`,
        `Customer: ${order.customerName || "Guest"} <${order.customerEmail || "no email"}>`,
        `Total: ${formatMoney(order.total)}`,
        `Status: ${statusLabel(order.status)}`,
        `Payment: ${paymentMethodLabel(order.paymentMethod)} (${paymentStatusLabel(order.paymentStatus)})`,
        ...(link ? [`Open in admin: ${link}`] : []),
      ],
      cta: link ? { label: "Open in admin", url: link } : undefined,
    }),
  };
}

export async function sendAdminOrderEventEmail({ order, event, to }: { order: MailOrder; event: AdminOrderEvent; to?: string }): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const env = getEnv();
  const recipient = to || env.ADMIN_EMAIL;
  if (!recipient) {
    return { sent: false, skipped: true, reason: "admin_email_not_configured" };
  }
  const message = buildAdminOrderEventEmail({ order, event });
  return sendMail({ to: recipient, ...message, idempotencyKey: `admin-${event}-${order.orderNumber}` });
}

// ---------------------------------------------------------------------------
// Contact form emails
// ---------------------------------------------------------------------------

type ContactMsg = {
  _id?: unknown;
  id?: unknown;
  name?: unknown;
  email?: unknown;
  topic?: unknown;
  message?: unknown;
  orderNumber?: unknown;
  createdAt?: unknown;
};

function contactId(msg: ContactMsg): string {
  const raw = msg._id ?? msg.id;
  return raw === undefined || raw === null ? "" : String(raw);
}

function firstContactName(msg: ContactMsg): string {
  const name = typeof msg.name === "string" ? msg.name.trim() : String(msg.name ?? "").trim();
  const parts = name.split(/\s+/).filter(Boolean);
  return parts[0] ?? "";
}

function truncateMessage(value: unknown, max: number): string {
  const text = String(value === undefined || value === null ? "" : value);
  if (text.length <= max) return text;
  return text.slice(0, max) + "…";
}

export function buildContactTeamEmail(msg: ContactMsg): { subject: string; html: string; text: string } {
  const name = msg.name;
  const email = msg.email;
  const topic = msg.topic;
  const message = msg.message;
  const orderNumber = msg.orderNumber;
  const createdAt = msg.createdAt;
  const firstName = firstContactName(msg);

  const subject = `Contact: ${String(topic)} — ${String(name)}`;

  const orderRow =
    orderNumber === null || orderNumber === undefined || String(orderNumber).trim() === ""
      ? ""
      : `<tr><td style="padding:4px 0;"><strong style="color:#29301d;">Order number:</strong> ${escapeHtml(orderNumber)}</td></tr>`;

  const bodyHtml = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
    <tr><td style="padding:4px 0;"><strong style="color:#29301d;">Name:</strong> ${escapeHtml(name)}</td></tr>
    <tr><td style="padding:4px 0;"><strong style="color:#29301d;">Email:</strong> <a href="mailto:${escapeHtml(email)}" style="color:#dc7954;text-decoration:none;">${escapeHtml(email)}</a></td></tr>
    <tr><td style="padding:4px 0;"><strong style="color:#29301d;">Topic:</strong> ${escapeHtml(topic)}</td></tr>
    ${orderRow}
    <tr><td style="padding:4px 0;"><strong style="color:#29301d;">Received at:</strong> ${escapeHtml(formatDate(createdAt))}</td></tr>
  </table>
  <div style="border:1px solid #dce3d1;background:#f3f6f0;padding:14px 16px;font-size:13px;line-height:1.6;color:#29301d;white-space:pre-wrap;">${escapeHtml(message)}</div>`;

  const textLines = [
    `Name: ${String(name)}`,
    `Email: ${String(email)}`,
    `Topic: ${String(topic)}`,
    ...(orderNumber === null || orderNumber === undefined || String(orderNumber).trim() === ""
      ? []
      : [`Order number: ${String(orderNumber)}`]),
    `Received at: ${formatDate(createdAt)}`,
    "",
    String(message),
  ];

  return {
    subject,
    html: renderEmail({
      preheader: subject,
      title: "New contact message",
      bodyHtml,
      cta: {
        label: `Reply to ${firstName}`,
        url: `mailto:${String(email)}?subject=${encodeURIComponent("Re: " + String(topic))}`,
      },
    }),
    text: renderText({
      greeting: "New contact message",
      lines: textLines,
      cta: {
        label: `Reply to ${firstName}`,
        url: `mailto:${String(email)}?subject=${encodeURIComponent("Re: " + String(topic))}`,
      },
    }),
  };
}

export async function sendContactTeamEmail(msg: ContactMsg): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const env = getEnv();
  const recipient = env.SUPPORT_EMAIL || env.ADMIN_EMAIL;
  if (!recipient) {
    return { sent: false, skipped: true, reason: "missing_recipient" };
  }
  const message = buildContactTeamEmail(msg);
  return sendMail({
    to: recipient,
    ...message,
    idempotencyKey: `contact-team-${contactId(msg)}`,
    kind: "other",
  });
}

export function buildContactAckEmail(msg: ContactMsg): { subject: string; html: string; text: string } {
  const topic = msg.topic;
  const message = msg.message;
  const firstName = firstContactName(msg);

  const subject = "We've got your message — AllPastels";
  const truncated = truncateMessage(message, 600);

  const bodyHtml = `<p style="font-size:14px;line-height:1.6;color:#51613a;">We've received your note about ${escapeHtml(topic)} and will reply to this email within one working day.</p>
  <div style="margin-top:16px;border-left:3px solid #dce3d1;padding:8px 12px;font-size:13px;line-height:1.6;color:#51613a;white-space:pre-wrap;">${escapeHtml(truncated)}</div>`;

  return {
    subject,
    html: renderEmail({
      preheader: subject,
      title: `Thanks, ${firstName}`,
      subtitleHtml: undefined,
      bodyHtml,
    }),
    text: renderText({
      greeting: `Thanks, ${firstName}`,
      lines: [
        `We've received your note about ${String(topic)} and will reply to this email within one working day.`,
        "",
        truncated,
      ],
    }),
  };
}

export async function sendContactAckEmail(msg: ContactMsg): Promise<{ sent: boolean; skipped?: boolean; reason?: string; error?: unknown }> {
  const email = msg.email;
  const message = buildContactAckEmail(msg);
  return sendMail({
    to: typeof email === "string" ? email : String(email ?? ""),
    ...message,
    idempotencyKey: `contact-ack-${contactId(msg)}`,
    kind: "other",
  });
}
