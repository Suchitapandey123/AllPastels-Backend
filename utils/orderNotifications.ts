import Order = require("../models/Order");
import Product = require("../models/Product");
import mongoose from "mongoose";
import User = require("../models/User");
import {
  sendOrderConfirmationEmail,
  sendAdminOrderEmail,
  sendOrderStatusEmail,
  sendPaymentReceivedEmail,
  sendAdminOrderEventEmail,
  sendPaymentRetryEmail,
  formatMoney,
  buildOrderLink,
} from "./mailer";
import type { MailOrder, MailOrderItem } from "./mailer";
import { toE164, sendWhatsApp } from "../services/whatsapp";
import type { WaTemplate } from "../services/whatsapp";
import { isEnabled } from "../config/notifications";

/**
 * Best-effort order notifications.
 *
 * Orders are never rolled back because an email failed. Every function here
 * resolves (never rejects) and records only successfully delivered messages
 * on the order document, which also makes retry/idempotency safe.
 */

type OrderItemLike = {
  product?: unknown;
  size?: string;
  qty?: number;
  priceAtPurchase?: number;
};

type NotifiableOrder = MailOrder & {
  _id?: unknown;
  user?: unknown;
  items?: OrderItemLike[];
  customerNotifiedAt?: Date | null;
  adminNotifiedAt?: Date | null;
};

type ProductDoc = {
  _id?: unknown;
  name?: string;
  images?: unknown;
};

type EmailItem = MailOrderItem & { price?: number };

function firstImage(product: unknown): string {
  if (!product || typeof product !== "object") return "";
  const images = (product as { images?: unknown }).images;
  if (!Array.isArray(images)) return "";
  const image = images.find(
    (value) => typeof value === "string" && (value as string).trim() !== ""
  );
  return typeof image === "string" ? image : "";
}

async function resolveCustomerEmail(order: unknown): Promise<string> {
  const o = order as NotifiableOrder | null;
  if (o && typeof o.customerEmail === "string" && o.customerEmail) {
    return o.customerEmail;
  }
  if (!o || !o.user) return "";
  try {
    const user = await User.findById(o.user).select("email");
    const email = user && (user as { email?: unknown }).email;
    return typeof email === "string" && email ? email : "";
  } catch {
    return "";
  }
}

export async function buildEmailItems(order: unknown): Promise<EmailItem[]> {
  const o = order as NotifiableOrder | null;
  const items = Array.isArray(o?.items) ? (o.items as OrderItemLike[]) : [];
  const productIds = items
    .map((item) => (item ? item.product : undefined))
    .filter(Boolean);

  let products: ProductDoc[] = [];
  try {
    products = (await Product.find({ _id: mongoose.trusted({ $in: productIds }) }).select(
      "name images price"
    )) as ProductDoc[];
  } catch {
    products = [];
  }
  const byId = new Map(
    products.map((product) => [String(product._id), product])
  );

  return items.map((rawItem) => {
    const item = rawItem as OrderItemLike;
    const productId =
      item.product &&
      typeof item.product === "object" &&
      item.product !== null &&
      (item.product as { _id?: unknown })._id
        ? String((item.product as { _id: unknown })._id)
        : String(item.product);

    const product =
      item.product &&
      typeof item.product === "object" &&
      item.product !== null &&
      (item.product as { name?: unknown }).name
        ? item.product
        : byId.get(productId);

    const productDoc = product as { name?: unknown } | undefined;
    const name =
      (productDoc && typeof productDoc.name === "string" && productDoc.name) ||
      "Product";

    const qty = item.qty as number;
    const price = item.priceAtPurchase as number;

    return {
      name,
      size: item.size || "",
      quantity: item.qty,
      price,
      lineTotal: price * qty,
      image: firstImage(product),
    };
  });
}

function logFailure(kind: string, orderNumber: unknown, result: unknown): void {
  const r = result as
    | { sent?: boolean; skipped?: boolean; error?: unknown }
    | null
    | undefined;
  if (r && r.sent === false && !r.skipped) {
    console.error(
      `[order-notifications] ${kind} email failed for ${orderNumber}:`,
      r.error || "unknown error"
    );
  }
}


async function maybeWhatsApp(
  event: string,
  template: WaTemplate,
  order: unknown,
  vars: Record<string, string>
): Promise<void> {
  try {
    const o = (order ?? {}) as {
      customerPhone?: unknown;
      shippingAddress?: { phone?: unknown } | null;
      orderNumber?: unknown;
    };
    if (!isEnabled(event, "customerWhatsApp")) return;
    const phone = toE164(o.customerPhone ?? o.shippingAddress?.phone);
    if (!phone) return;
    await sendWhatsApp({
      to: phone,
      template,
      vars,
      idempotencyKey: `wa-${template}-${String(o.orderNumber ?? "")}`,
    });
  } catch {
    // swallow
  }
}

export async function notifyOrderCreated(order: unknown): Promise<void> {
  const o = order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;
  try {
    const fresh = await Order.findById(o._id);
    if (!fresh) return;

    const items = await buildEmailItems(fresh);
    const customerEmail = await resolveCustomerEmail(fresh);

    const tasks: Promise<void>[] = [];
    const freshOrder = fresh as NotifiableOrder;
    if (
      customerEmail &&
      !freshOrder.customerNotifiedAt &&
      isEnabled("order.created", "customerEmail")
    ) {
      tasks.push(
        sendOrderConfirmationEmail({
          order: fresh as MailOrder,
          items,
          customerName: (fresh as { customerName?: unknown }).customerName,
          to: customerEmail,
        }).then(async (result) => {
          logFailure(
            "customer",
            (fresh as { orderNumber?: unknown }).orderNumber,
            result
          );
          if (result && result.sent) {
            await Order.updateOne(
              {
                _id: (fresh as { _id: unknown })._id,
                customerNotifiedAt: null,
              },
              { $set: { customerNotifiedAt: new Date() } }
            ).catch(() => {});
          }
        })
      );
    }

    if (!freshOrder.adminNotifiedAt && isEnabled("order.created", "adminEmail")) {
      tasks.push(
        sendAdminOrderEmail({ order: fresh as MailOrder, items }).then(
          async (result) => {
            logFailure(
              "admin",
              (fresh as { orderNumber?: unknown }).orderNumber,
              result
            );
            if (result && result.sent) {
              await Order.updateOne(
                {
                  _id: (fresh as { _id: unknown })._id,
                  adminNotifiedAt: null,
                },
                { $set: { adminNotifiedAt: new Date() } }
              ).catch(() => {});
            }
          }
        )
      );
    }

    const freshOrderAny = fresh as { customerName?: unknown; orderNumber?: unknown; total?: unknown };
    const customerNameStr =
      typeof freshOrderAny.customerName === "string" ? freshOrderAny.customerName : "";
    const firstName = customerNameStr.trim().split(/\s+/)[0] ?? "";
    void maybeWhatsApp("order.created", "order_placed", fresh, {
      name: firstName,
      orderNumber: String(freshOrderAny.orderNumber ?? ""),
      total: formatMoney(freshOrderAny.total),
    });

    await Promise.allSettled(tasks);
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error(
      "[order-notifications] creation notification failed:",
      e && e.message
    );
  }
}

const STATUS_TO_WA_TEMPLATE: Record<string, WaTemplate> = {
  shipped: "order_shipped",
  delivered: "order_delivered",
  cancelled: "order_cancelled",
  payment_failed: "payment_failed",
  refunded: "refunded",
};

export async function notifyOrderStatusChanged(
  order: unknown,
  previousStatus: unknown
): Promise<void> {
  const o = order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;
  if (previousStatus === o.status) return;

  const status = String(o.status);
  const template = STATUS_TO_WA_TEMPLATE[status];
  if (template) {
    const event = `order.status.${status}`;
    const customerNameStr =
      typeof (o as { customerName?: unknown }).customerName === "string"
        ? (o as { customerName: string }).customerName
        : "";
    const firstName = customerNameStr.trim().split(/\s+/)[0] ?? "";
    const customerEmail = (o as { customerEmail?: unknown }).customerEmail;
    void maybeWhatsApp(event, template, o, {
      name: firstName,
      orderNumber: String(o.orderNumber),
      link: buildOrderLink(o.orderNumber, customerEmail),
    });
  }

  if (!isEnabled(`order.status.${status}`, "customerEmail")) return;
  try {
    const fresh = await Order.findById(o._id);
    if (!fresh) return;
    const resolvedCustomerEmail = await resolveCustomerEmail(fresh);
    if (!resolvedCustomerEmail) return;
    const items = await buildEmailItems(fresh);
    const result = await sendOrderStatusEmail({
      order: fresh as MailOrder,
      items,
      status: (fresh as { status?: unknown }).status,
      previousStatus,
      to: resolvedCustomerEmail,
    });
    logFailure(
      "status",
      (fresh as { orderNumber?: unknown }).orderNumber,
      result
    );
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error(
      "[order-notifications] status notification failed:",
      e && e.message
    );
  }
}

export async function notifyPaymentReceived(order: unknown): Promise<void> {
  const o = order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;
  try {
    const fresh = await Order.findById(o._id);
    if (!fresh) return;
    const items = await buildEmailItems(fresh);
    const customerEmail = await resolveCustomerEmail(fresh);
    const tasks: Promise<void>[] = [];
    if (customerEmail && isEnabled("order.paymentReceived", "customerEmail")) {
      tasks.push(
        sendPaymentReceivedEmail({
          order: fresh as MailOrder,
          items,
          to: customerEmail,
        }).then((result) => {
          logFailure("payment-received", (fresh as { orderNumber?: unknown }).orderNumber, result);
        })
      );
    }
    if (isEnabled("order.paymentReceived", "adminEmail")) {
      tasks.push(
        sendAdminOrderEventEmail({
          order: fresh as MailOrder,
          event: "paymentReceived",
        }).then((result) => {
          logFailure("payment-received-admin", (fresh as { orderNumber?: unknown }).orderNumber, result);
        })
      );
    }
    await Promise.allSettled(tasks);
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error("[order-notifications] payment received notification failed:", e && e.message);
  }
}

export async function notifyPaymentFailedAdmin(order: unknown): Promise<void> {
  const o = order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;
  if (!isEnabled("order.paymentFailed", "adminEmail")) return;
  try {
    const fresh = await Order.findById(o._id);
    if (!fresh) return;
    const result = await sendAdminOrderEventEmail({
      order: fresh as MailOrder,
      event: "paymentFailed",
    });
    logFailure("payment-failed-admin", (fresh as { orderNumber?: unknown }).orderNumber, result);
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error("[order-notifications] payment failed admin notification failed:", e && e.message);
  }
}

export async function notifyCancelledByCustomerAdmin(order: unknown): Promise<void> {
  const o = order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;
  if (!isEnabled("order.cancelledByCustomer", "adminEmail")) return;
  try {
    const fresh = await Order.findById(o._id);
    if (!fresh) return;
    const result = await sendAdminOrderEventEmail({
      order: fresh as MailOrder,
      event: "cancelledByCustomer",
    });
    logFailure("cancelled-by-customer-admin", (fresh as { orderNumber?: unknown }).orderNumber, result);
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error("[order-notifications] cancelled by customer admin notification failed:", e && e.message);
  }
}

export async function notifyRefundedAdmin(order: unknown): Promise<void> {
  const o = order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;
  if (!isEnabled("order.status.refunded", "adminEmail")) return;
  try {
    const fresh = await Order.findById(o._id);
    if (!fresh) return;
    const result = await sendAdminOrderEventEmail({
      order: fresh as MailOrder,
      event: "refunded",
    });
    logFailure("refunded-admin", (fresh as { orderNumber?: unknown }).orderNumber, result);
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error("[order-notifications] refunded admin notification failed:", e && e.message);
  }
}

export async function notifyAfterPaymentEvent(outcome: {
  result: string;
  order?: unknown;
  previousStatus?: string;
  eventId?: string;
}): Promise<void> {
  if (outcome.result !== "applied") return;
  const o = outcome.order as NotifiableOrder | null;
  if (!o || !o.orderNumber) return;

  const paymentStatus = (o as { paymentStatus?: unknown }).paymentStatus;
  if (paymentStatus === "paid") {
    if (outcome.previousStatus && outcome.previousStatus !== o.status) {
      await notifyOrderStatusChanged(o, outcome.previousStatus);
    }
    await notifyPaymentReceived(o);
    return;
  }
  if (paymentStatus === "failed") {
    await notifyPaymentFailedAdmin(o);
    if (isEnabled("order.paymentFailed", "customerEmail")) {
      try {
        const fresh = await Order.findById((o as { _id?: unknown })._id);
        if (!fresh) return;
        const customerEmail = await resolveCustomerEmail(fresh);
        if (!customerEmail) return;
        const eventId =
          outcome.eventId ||
          (Array.isArray((fresh as { processedEvents?: unknown[] }).processedEvents)
            ? String(
                (fresh as { processedEvents: unknown[] }).processedEvents.slice(-1)[0]
              )
            : "");
        await sendPaymentRetryEmail({
          order: fresh as MailOrder,
          to: customerEmail,
          eventId,
        });
      } catch (err) {
        const e = err as { message?: unknown } | null;
        console.error(
          "[order-notifications] payment retry email failed:",
          e && e.message
        );
      }
    }
  }
}
