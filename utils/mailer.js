const nodemailer = require("nodemailer");

/**
 * Transactional email infrastructure.
 *
 * SMTP credentials are read exclusively from the environment. Nothing here is
 * ever exposed to the storefront bundle. Order notifications degrade
 * gracefully: a transport failure returns `{ sent: false }` instead of
 * throwing, so a successfully created order is never rolled back or lost.
 */

const STATUS_LABELS = {
  placed: "Pending",
  confirmed: "Confirmed",
  processing: "Processing",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
  payment_failed: "Payment Failed",
  refunded: "Refunded",
};

const PAYMENT_METHOD_LABELS = {
  cod: "Cash on Delivery",
  online: "Online Payment",
};

const PAYMENT_STATUS_LABELS = {
  pending: "Pending",
  paid: "Paid",
  failed: "Failed",
  refunded: "Refunded",
};

function isEmailConfigured() {
  return Boolean(
    process.env.SMTP_HOST &&
      process.env.SMTP_FROM &&
      process.env.FRONTEND_URL
  );
}

function getTransporter() {
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE || "false") === "true";
  const auth =
    process.env.SMTP_USER && process.env.SMTP_PASS
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
}

function siteOrigin() {
  return String(process.env.FRONTEND_URL || "").replace(/\/+$/, "");
}

function adminOrigin() {
  const raw = process.env.ADMIN_PANEL_URL || process.env.ADMIN_URL || "";
  return String(raw).replace(/\/+$/, "");
}

function supportEmail() {
  return process.env.SUPPORT_EMAIL || process.env.SMTP_FROM || "support@allpastels.com";
}

function supportPhone() {
  return process.env.SUPPORT_PHONE || "";
}

function fromAddress() {
  const name = process.env.SMTP_FROM_NAME || "AllPastels";
  return `"${name}" <${process.env.SMTP_FROM}>`;
}

function logoUrl() {
  if (process.env.EMAIL_LOGO_URL) return process.env.EMAIL_LOGO_URL;
  const base = siteOrigin();
  return base ? `${base}/allpastels-logo.svg` : "";
}

function buildVerificationLink(rawToken) {
  return `${siteOrigin()}/verify-email?token=${encodeURIComponent(rawToken)}`;
}

function buildPasswordResetLink(rawToken) {
  return `${siteOrigin()}/reset-password?token=${encodeURIComponent(rawToken)}`;
}

function buildOrderLink(orderNumber, customerEmail) {
  const base = `${siteOrigin()}/orders/${encodeURIComponent(orderNumber)}`;
  return customerEmail
    ? `${base}?email=${encodeURIComponent(customerEmail)}`
    : base;
}

function buildAdminOrderLink(orderNumber) {
  const base = adminOrigin();
  return base ? `${base}/orders/${encodeURIComponent(orderNumber)}` : "";
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMoney(value) {
  const amount = Number(value);
  return `₹${(Number.isFinite(amount) ? amount : 0).toLocaleString("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

function formatDate(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function absoluteImageUrl(value) {
  if (!value || typeof value !== "string") return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("//")) return `https:${value}`;
  const base = siteOrigin();
  if (!base) return "";
  return `${base}${value.startsWith("/") ? "" : "/"}${value}`;
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || "Pending";
}

function paymentMethodLabel(method) {
  return PAYMENT_METHOD_LABELS[method] || "Cash on Delivery";
}

function paymentStatusLabel(status) {
  return PAYMENT_STATUS_LABELS[status] || status || "Pending";
}

function addressLines(address) {
  if (!address) return [];
  return [
    address.fullName,
    address.line1,
    address.line2,
    [address.city, address.state, address.postalCode].filter(Boolean).join(", "),
    address.country,
    address.phone ? `Phone: ${address.phone}` : "",
  ].filter(Boolean);
}

function emailShell(title, subtitle, bodyHtml) {
  const logo = logoUrl();
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f3f6f0;color:#29301d;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f6f0;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#fff8ef;border:1px solid #dce3d1;">
            <tr>
              <td style="background:#29301d;padding:24px 28px;text-align:center;">
                ${
                  logo
                    ? `<img src="${escapeHtml(logo)}" alt="AllPastels" height="36" style="height:36px;max-width:220px;display:inline-block;" />`
                    : `<span style="color:#fff8ef;font-size:26px;letter-spacing:1px;font-family:Georgia,serif;">AllPastels</span>`
                }
                <div style="color:#c5d1b3;font-size:11px;letter-spacing:2px;text-transform:uppercase;margin-top:8px;">Everyday, elevated.</div>
              </td>
            </tr>
            <tr>
              <td style="padding:32px 28px 12px;">
                <h1 style="margin:0 0 8px;font-family:Georgia,serif;font-size:28px;font-weight:400;color:#29301d;">${escapeHtml(title)}</h1>
                ${
                  subtitle
                    ? `<p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#51613a;">${subtitle}</p>`
                    : ""
                }
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 36px;">${bodyHtml}</td>
            </tr>
            <tr>
              <td style="background:#f3f6f0;border-top:1px solid #dce3d1;padding:20px 28px;text-align:center;">
                <p style="margin:0 0 6px;font-size:12px;color:#51613a;">Need help? Email <a href="mailto:${escapeHtml(supportEmail())}" style="color:#dc7954;text-decoration:none;">${escapeHtml(supportEmail())}</a>${supportPhone() ? ` or call ${escapeHtml(supportPhone())}` : ""}.</p>
                <p style="margin:0;font-size:11px;color:#7a9157;">&copy; ${new Date().getFullYear()} AllPastels. All rights reserved.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function orderSummaryTable(order, items, { admin = false } = {}) {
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

function detailsBox(order, { admin = false } = {}) {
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

function buildOrderConfirmationEmail({ order, items, customerName }) {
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
    ${detailsBox(order)}
    <div style="margin-top:26px;text-align:center;">
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#dc7954;color:#fff8ef;text-decoration:none;padding:12px 24px;font-size:13px;font-weight:bold;letter-spacing:0.5px;">View your order</a>
    </div>`;
  return {
    subject: `Order ${order.orderNumber} confirmed — AllPastels`,
    html: emailShell("Your order is confirmed", subtitle, body),
    text: `Hi${
      firstName ? ` ${firstName}` : ""
    },\n\nYour AllPastels order ${order.orderNumber} has been received.\nOrder date: ${formatDate(
      order.createdAt
    )}\nStatus: ${statusLabel(order.status)}\nTotal: ${formatMoney(
      order.total
    )}\nPayment: ${paymentMethodLabel(order.paymentMethod)} (${paymentStatusLabel(
      order.paymentStatus
    )})\n\nView your order: ${link}\n\nQuestions? Contact ${supportEmail()}.\n\nAllPastels`,
  };
}

function buildAdminOrderEmail({ order, items }) {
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
    ${detailsBox(order, { admin: true })}
    ${
      link
        ? `<div style="margin-top:26px;text-align:center;"><a href="${escapeHtml(link)}" style="display:inline-block;background:#29301d;color:#fff8ef;text-decoration:none;padding:12px 24px;font-size:13px;font-weight:bold;letter-spacing:0.5px;">Open in admin panel</a></div>`
        : ""
    }`;
  return {
    subject: `New order ${order.orderNumber} — ${formatMoney(order.total)}`,
    html: emailShell("New order received", "A new order was placed on the storefront.", body),
    text: `New AllPastels order ${order.orderNumber}\nValue: ${formatMoney(
      order.total
    )}\nCustomer: ${order.customerName || "Guest"} <${order.customerEmail || "no email"}>\nPayment: ${paymentMethodLabel(
      order.paymentMethod
    )} (${paymentStatusLabel(order.paymentStatus)})\n\n${
      link ? `Open in admin: ${link}\n` : ""
    }`,
  };
}

function buildOrderStatusEmail({ order, items, status, previousStatus }) {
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
  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;font-size:13px;color:#51613a;">
      <tr><td><strong style="color:#29301d;">Order number:</strong> ${escapeHtml(order.orderNumber)}</td></tr>
      <tr><td><strong style="color:#29301d;">Previous status:</strong> ${escapeHtml(statusLabel(previousStatus))}</td></tr>
      <tr><td><strong style="color:#29301d;">New status:</strong> ${escapeHtml(label)}</td></tr>
      <tr><td><strong style="color:#29301d;">Total:</strong> ${escapeHtml(formatMoney(order.total))}</td></tr>
    </table>
    ${orderSummaryTable(order, items)}
    ${detailsBox(order)}
    <div style="margin-top:26px;text-align:center;">
      <a href="${escapeHtml(link)}" style="display:inline-block;background:#dc7954;color:#fff8ef;text-decoration:none;padding:12px 24px;font-size:13px;font-weight:bold;letter-spacing:0.5px;">Track your order</a>
    </div>`;
  return {
    subject: `${headline} — ${order.orderNumber}`,
    html: emailShell(headline, subtitle, body),
    text: `Hi,\n\nOrder ${order.orderNumber} is now ${label}.\nTotal: ${formatMoney(
      order.total
    )}\nTrack your order: ${link}\n\nQuestions? Contact ${supportEmail()}.\n\nAllPastels`,
  };
}

async function sendMail({ to, subject, html, text }) {
  if (process.env.ORDER_EMAILS_DISABLED === "1") {
    return { sent: false, skipped: true, reason: "order_emails_disabled" };
  }
  if (!isEmailConfigured()) {
    return { sent: false, skipped: true, reason: "email_not_configured" };
  }
  if (!to) {
    return { sent: false, skipped: true, reason: "missing_recipient" };
  }
  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from: fromAddress(),
      to,
      subject,
      html,
      text,
    });
    return { sent: true };
  } catch (err) {
    // Never log credentials or full message bodies.
    console.error("[mailer] delivery failed:", err && err.message);
    return { sent: false, error: err && err.message };
  }
}

// Sends the verification email. Never logs the token or link.
async function sendVerificationEmail({ to, name, rawToken }) {
  const link = buildVerificationLink(rawToken);
  const transporter = getTransporter();
  const fromName = process.env.SMTP_FROM_NAME || "AllPastels";
  await transporter.sendMail({
    from: `"${fromName}" <${process.env.SMTP_FROM}>`,
    to,
    subject: "Verify your AllPastels email",
    text: `Hi ${name},\n\nPlease verify your email by opening this link (expires in 24 hours):\n${link}\n\nIf you did not create this account, you can ignore this email.`,
    html: `<p>Hi ${escapeHtml(name)},</p><p>Please verify your email by clicking the link below (expires in 24 hours):</p><p><a href="${link}">Verify my email</a></p><p>If you did not create this account, you can ignore this email.</p>`,
  });
  return { sent: true };
}

// Sends the password-reset email. Never logs the token or link.
async function sendPasswordResetEmail({ to, name, rawToken, expiresInMinutes = 15 }) {
  const link = buildPasswordResetLink(rawToken);
  const transporter = getTransporter();
  const fromName = process.env.SMTP_FROM_NAME || "AllPastels";
  await transporter.sendMail({
    from: `"${fromName}" <${process.env.SMTP_FROM}>`,
    to,
    subject: "Reset your AllPastels password",
    text: `Hi ${name},\n\nWe received a request to reset your AllPastels password. Open this link to choose a new one (expires in ${expiresInMinutes} minutes):\n${link}\n\nIf you did not request this, you can ignore this email — your password will stay the same.`,
    html: `<p>Hi ${escapeHtml(name)},</p><p>We received a request to reset your AllPastels password. Click the link below to choose a new one (expires in ${expiresInMinutes} minutes):</p><p><a href="${link}">Reset my password</a></p><p>If you did not request this, you can ignore this email — your password will stay the same.</p>`,
  });
  return { sent: true };
}

async function sendOrderConfirmationEmail({ order, items, customerName, to }) {
  const message = buildOrderConfirmationEmail({ order, items, customerName });
  return sendMail({ to: to || order.customerEmail, ...message });
}

async function sendAdminOrderEmail({ order, items }) {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) {
    return { sent: false, skipped: true, reason: "admin_email_not_configured" };
  }
  const message = buildAdminOrderEmail({ order, items });
  return sendMail({ to: adminEmail, ...message });
}

async function sendOrderStatusEmail({ order, items, status, previousStatus, to }) {
  const message = buildOrderStatusEmail({ order, items, status, previousStatus });
  return sendMail({ to: to || order.customerEmail, ...message });
}

module.exports = {
  isEmailConfigured,
  buildVerificationLink,
  buildPasswordResetLink,
  buildOrderLink,
  buildAdminOrderLink,
  buildOrderConfirmationEmail,
  buildAdminOrderEmail,
  buildOrderStatusEmail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendOrderConfirmationEmail,
  sendAdminOrderEmail,
  sendOrderStatusEmail,
  statusLabel,
  paymentMethodLabel,
  paymentStatusLabel,
  addressLines,
  escapeHtml,
  formatMoney,
  formatDate,
};
