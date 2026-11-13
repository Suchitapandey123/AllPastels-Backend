const Order = require("../models/Order");
const Product = require("../models/Product");
const User = require("../models/User");
const {
  sendOrderConfirmationEmail,
  sendAdminOrderEmail,
  sendOrderStatusEmail,
} = require("./mailer");

/**
 * Best-effort order notifications.
 *
 * Orders are never rolled back because an email failed. Every function here
 * resolves (never rejects) and records only successfully delivered messages
 * on the order document, which also makes retry/idempotency safe.
 */

const NOTIFIABLE_STATUSES = new Set([
  "confirmed",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "payment_failed",
  "refunded",
]);

function firstImage(product) {
  if (!product || !Array.isArray(product.images)) return "";
  const image = product.images.find((value) => typeof value === "string" && value.trim());
  return image || "";
}

async function resolveCustomerEmail(order) {
  if (order.customerEmail) return order.customerEmail;
  if (!order.user) return "";
  try {
    const user = await User.findById(order.user).select("email");
    return user && user.email ? user.email : "";
  } catch (_) {
    return "";
  }
}

async function buildEmailItems(order) {
  const productIds = (order.items || [])
    .map((item) => item.product)
    .filter(Boolean);
  let products = [];
  try {
    products = await Product.find({ _id: { $in: productIds } }).select(
      "name images price"
    );
  } catch (_) {
    products = [];
  }
  const byId = new Map(products.map((product) => [String(product._id), product]));

  return (order.items || []).map((item) => {
    const productId =
      item.product && item.product._id ? String(item.product._id) : String(item.product);
    const product =
      item.product && item.product.name ? item.product : byId.get(productId);
    return {
      name: (product && product.name) || "Product",
      size: item.size || "",
      quantity: item.qty,
      price: item.priceAtPurchase,
      lineTotal: item.priceAtPurchase * item.qty,
      image: firstImage(product),
    };
  });
}

function logFailure(kind, orderNumber, result) {
  if (result && result.sent === false && !result.skipped) {
    console.error(
      `[order-notifications] ${kind} email failed for ${orderNumber}:`,
      result.error || "unknown error"
    );
  }
}

async function notifyOrderCreated(order) {
  if (!order || !order.orderNumber) return;
  try {
    const fresh = await Order.findById(order._id);
    if (!fresh) return;

    const items = await buildEmailItems(fresh);
    const customerEmail = await resolveCustomerEmail(fresh);

    const tasks = [];
    if (customerEmail && !fresh.customerNotifiedAt) {
      tasks.push(
        sendOrderConfirmationEmail({
          order: fresh,
          items,
          customerName: fresh.customerName,
          to: customerEmail,
        }).then(async (result) => {
          logFailure("customer", fresh.orderNumber, result);
          if (result && result.sent) {
            await Order.updateOne(
              { _id: fresh._id, customerNotifiedAt: null },
              { $set: { customerNotifiedAt: new Date() } }
            ).catch(() => {});
          }
        })
      );
    }

    if (!fresh.adminNotifiedAt) {
      tasks.push(
        sendAdminOrderEmail({ order: fresh, items }).then(async (result) => {
          logFailure("admin", fresh.orderNumber, result);
          if (result && result.sent) {
            await Order.updateOne(
              { _id: fresh._id, adminNotifiedAt: null },
              { $set: { adminNotifiedAt: new Date() } }
            ).catch(() => {});
          }
        })
      );
    }

    await Promise.allSettled(tasks);
  } catch (err) {
    console.error(
      "[order-notifications] creation notification failed:",
      err && err.message
    );
  }
}

async function notifyOrderStatusChanged(order, previousStatus) {
  if (!order || !order.orderNumber) return;
  if (!NOTIFIABLE_STATUSES.has(order.status)) return;
  if (previousStatus === order.status) return;
  try {
    const fresh = await Order.findById(order._id);
    if (!fresh) return;
    const customerEmail = await resolveCustomerEmail(fresh);
    if (!customerEmail) return;
    const items = await buildEmailItems(fresh);
    const result = await sendOrderStatusEmail({
      order: fresh,
      items,
      status: fresh.status,
      previousStatus,
      to: customerEmail,
    });
    logFailure("status", fresh.orderNumber, result);
  } catch (err) {
    console.error(
      "[order-notifications] status notification failed:",
      err && err.message
    );
  }
}

module.exports = {
  notifyOrderCreated,
  notifyOrderStatusChanged,
  buildEmailItems,
};
