import mongoose from "mongoose";
import OrderModule = require("../../models/Order");
import { toMinor } from "./config";
import type { PaymentEvent } from "./types";

const Order = OrderModule;

export type ApplyPaymentEventResult = {
  result: "applied" | "duplicate" | "ignored" | "rejected";
  reason?: string;
  order?: unknown;
  previousStatus?: string;
  eventId?: string;
};

export async function applyPaymentEvent(
  ev: PaymentEvent
): Promise<ApplyPaymentEventResult> {
  let order: unknown = null;
  if (ev.orderNumber) {
    order = await Order.findOne({ orderNumber: ev.orderNumber });
  } else if (ev.providerOrderId) {
    order = await Order.findOne({ providerOrderId: ev.providerOrderId });
  }
  if (!order) {
    return { result: "rejected", reason: "order_not_found" };
  }

  const ord = order as unknown as Record<string, unknown>;
  if (ord.paymentMethod !== "online") {
    return { result: "rejected", reason: "not_online", order };
  }
  if (ord.paymentProvider && ord.paymentProvider !== ev.provider) {
    return { result: "rejected", reason: "provider_mismatch", order };
  }

  const expected = toMinor(Number(ord.total));
  if (
    ev.amountMinor !== expected ||
    String(ev.currency).toUpperCase() !== "INR"
  ) {
    console.error(`[payments] rejected amount_mismatch for ${ord.orderNumber}`);
    return { result: "rejected", reason: "amount_mismatch", order };
  }

  const eventId = ev.eventId;
  const idem = await Order.findOneAndUpdate(
    { _id: ord._id, processedEvents: mongoose.trusted({ $ne: eventId }) },
    { $addToSet: { processedEvents: eventId } },
    { new: true }
  );
  if (!idem) {
    const current = await Order.findById(ord._id).populate("items.product");
    return {
      result: "duplicate",
      order: current ?? order,
      previousStatus: String(ord.status),
      eventId,
    };
  }

  const currentOrder = idem as unknown as Record<string, unknown>;
  const previousStatus = String(currentOrder.status ?? ord.status);

  if (ev.kind === "paid") {
    if (currentOrder.paymentStatus === "paid") {
      const populated = await Order.findById(currentOrder._id).populate(
        "items.product"
      );
      return {
        result: "duplicate",
        order: populated ?? currentOrder,
        previousStatus,
        eventId,
      };
    }
    // The shopper was charged, but the order is already closed (cancelled by
    // an admin, failed earlier, or refunded). Never drop the payment: record it,
    // keep the status, and leave a note so the team refunds it.
    if (["cancelled", "payment_failed", "refunded"].includes(String(currentOrder.status))) {
      const recorded = await Order.findOneAndUpdate(
        { _id: currentOrder._id, paymentStatus: mongoose.trusted({ $ne: "paid" }) },
        {
          $set: {
            paymentStatus: "paid",
            paidAt: new Date(),
            paymentReference: ev.providerPaymentId,
            paymentProvider: ev.provider,
            providerPaymentId: ev.providerPaymentId,
            amountMinor: ev.amountMinor,
          },
          $push: {
            statusHistory: {
              status: currentOrder.status,
              by: null,
              note: `Payment received after the order was ${String(currentOrder.status)} (${ev.provider}) — refund needed`,
            },
          },
        },
        { new: true }
      ).populate("items.product");
      return {
        result: recorded ? "applied" : "duplicate",
        reason: "needs_refund",
        order: recorded ?? currentOrder,
        previousStatus,
        eventId,
      };
    }

    const nextStatus =
      currentOrder.status === "placed" ? "confirmed" : currentOrder.status;
    const historyEntry = {
      status: nextStatus,
      by: null,
      note: `Online payment verified (${ev.provider})`,
    };
    const set: Record<string, unknown> = {
      paymentStatus: "paid",
      paymentReference: ev.providerPaymentId,
      paidAt: new Date(),
      paymentProvider: ev.provider,
      providerPaymentId: ev.providerPaymentId,
      amountMinor: ev.amountMinor,
    };
    if (ev.providerOrderId) set.providerOrderId = ev.providerOrderId;
    if (nextStatus !== currentOrder.status) set.status = nextStatus;
    const update: Record<string, unknown> = { $set: set };
    if (nextStatus !== currentOrder.status) {
      update.$push = { statusHistory: historyEntry };
    }
    const updated = await Order.findOneAndUpdate(
      {
        _id: currentOrder._id,
        paymentStatus: mongoose.trusted({ $in: ["pending", "failed"] }),
      },
      update,
      { new: true }
    ).populate("items.product");
    if (!updated) {
      const cur = await Order.findById(currentOrder._id).populate(
        "items.product"
      );
      return {
        result: "duplicate",
        order: cur,
        previousStatus,
        eventId,
      };
    }
    return { result: "applied", order: updated, previousStatus, eventId };
  }

  // failed
  if (currentOrder.paymentStatus === "paid") {
    const populated = await Order.findById(currentOrder._id).populate(
      "items.product"
    );
    return {
      result: "ignored",
      order: populated ?? currentOrder,
      previousStatus,
      eventId,
    };
  }
  const updated = await Order.findOneAndUpdate(
    // Never overwrite a success that landed in between.
    { _id: currentOrder._id, paymentStatus: mongoose.trusted({ $ne: "paid" }) },
    { $set: { paymentStatus: "failed", paymentProvider: ev.provider } },
    { new: true }
  ).populate("items.product");
  return {
    result: "applied",
    order: updated ?? currentOrder,
    previousStatus,
    eventId,
  };
}
