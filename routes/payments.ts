import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import Order = require("../models/Order");
import { optionalAuth } from "../middleware/auth";
import { paymentStartLimiter } from "../middleware/rateLimit";
import { getEnv } from "../config/env";
import {
  isRazorpayConfigured,
  createRazorpayOrder,
  fetchRazorpayPayment,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from "../services/payments/razorpay";
import {
  isStripeConfigured,
  createCheckoutSession,
  retrieveCheckoutSession,
  verifyStripeSignature,
} from "../services/payments/stripe";
import { applyPaymentEvent } from "../services/payments/applyPaymentEvent";
import { defaultProvider, enabledProviders, toMinor } from "../services/payments/config";
import { verifyOrderLookup, signOrderLookup } from "../utils/orderLookupToken";
import { notifyAfterPaymentEvent } from "../utils/orderNotifications";
import type { PaymentEvent } from "../services/payments/types";

const router = Router();

// GET /api/payments/options — what the checkout may offer. An online provider
// is listed only when it is enabled AND its keys are set. COD is always there.
router.get("/options", (_req: Request, res: Response) => {
  const online = enabledProviders().filter((p) =>
    p === "razorpay" ? isRazorpayConfigured() : isStripeConfigured()
  );
  const preferred = defaultProvider();
  return res.json({
    success: true,
    data: {
      methods: ["cod", ...online],
      defaultOnline: online.includes(preferred) ? preferred : online[0] ?? null,
      razorpayKeyId: online.includes("razorpay") ? getEnv().RAZORPAY_KEY_ID ?? null : null,
    },
  });
});

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

router.post("/start", optionalAuth, paymentStartLimiter, async (req: Request, res: Response) => {
  const body = asRecord(req.body);
  const orderNumber = body.orderNumber;
  if (typeof orderNumber !== "string" || !/^AP-\d{5}$/.test(orderNumber)) {
    return res.status(400).json({ success: false, message: "Invalid order number" });
  }
  const lookupToken = body.lookupToken;

  try {
    const order = await Order.findOne({ orderNumber });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const ord = order as unknown as Record<string, unknown>;

    // Access control
    if (ord.user) {
      if (!req.user || String(req.user.sub) !== String(ord.user)) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    } else {
      const ok = verifyOrderLookup(lookupToken, orderNumber, String(ord.customerEmail ?? ""));
      if (!ok) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    }

    if (
      ord.paymentMethod !== "online" ||
      (ord.paymentStatus !== "pending" && ord.paymentStatus !== "failed") ||
      ord.status !== "placed"
    ) {
      return res.status(409).json({
        success: false,
        message: "This order can't be paid online any more.",
      });
    }

    const provider = (typeof ord.paymentProvider === "string" && ord.paymentProvider) || defaultProvider();
    if (provider !== "razorpay" && provider !== "stripe") {
      return res.status(400).json({ success: false, message: "This payment option is not available" });
    }

    if (provider === "razorpay") {
      if (!isRazorpayConfigured()) {
        return res.status(503).json({ success: false, message: "Online payment is not configured" });
      }

      let providerOrderId = (ord.providerOrderId as string | null) ?? null;
      let amountMinor = (ord.amountMinor as number | null) ?? null;
      if (!providerOrderId) {
        try {
          const created = await createRazorpayOrder(orderNumber, toMinor(Number(ord.total)));
          providerOrderId = created.id;
          amountMinor = toMinor(Number(ord.total));
          await Order.updateOne(
            { _id: ord._id },
            { $set: { providerOrderId, amountMinor } }
          );
        } catch {
          return res.status(502).json({ success: false, message: "Payment provider unavailable" });
        }
      }
      if (amountMinor === null) {
        amountMinor = toMinor(Number(ord.total));
      }

      return res.status(200).json({
        success: true,
        data: {
          provider: "razorpay",
          keyId: getEnv().RAZORPAY_KEY_ID,
          providerOrderId,
          amountMinor,
          currency: "INR",
          orderNumber,
          prefill: {
            name: ord.customerName,
            email: ord.customerEmail,
            contact: ord.customerPhone,
          },
        },
      });
    }

    // stripe
    if (!isStripeConfigured()) {
      return res.status(503).json({ success: false, message: "Online payment is not configured" });
    }

    const customerEmail =
      typeof ord.customerEmail === "string" ? ord.customerEmail : undefined;
    const stripeLookupToken = ord.user
      ? undefined
      : signOrderLookup(orderNumber, String(ord.customerEmail ?? "")) || undefined;

    try {
      const session = await createCheckoutSession({
        orderNumber,
        amountMinor: toMinor(Number(ord.total)),
        customerEmail,
        lookupToken: stripeLookupToken,
      });
      const amountMinor = toMinor(Number(ord.total));
      await Order.updateOne(
        { _id: ord._id },
        { $set: { providerOrderId: session.id, amountMinor } }
      );
      return res.status(200).json({
        success: true,
        data: {
          provider: "stripe",
          url: session.url,
          orderNumber,
        },
      });
    } catch {
      return res.status(502).json({ success: false, message: "Payment provider unavailable" });
    }
  } catch {
    return res.status(500).json({ success: false, message: "Failed to start payment" });
  }
});

router.post("/razorpay/verify", paymentStartLimiter, async (req: Request, res: Response) => {
  const body = asRecord(req.body);
  const orderNumber = body.orderNumber;
  const razorpayOrderId = body.razorpay_order_id;
  const razorpayPaymentId = body.razorpay_payment_id;
  const razorpaySignature = body.razorpay_signature;

  if (
    typeof orderNumber !== "string" ||
    typeof razorpayOrderId !== "string" ||
    typeof razorpayPaymentId !== "string" ||
    typeof razorpaySignature !== "string"
  ) {
    return res.status(400).json({ success: false, message: "Payment could not be verified" });
  }

  try {
    const order = await Order.findOne({ orderNumber });
    const ord = order as unknown as Record<string, unknown> | null;
    if (!order || !ord || ord.providerOrderId !== razorpayOrderId) {
      return res.status(400).json({ success: false, message: "Payment could not be verified" });
    }

    if (!verifyCheckoutSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature)) {
      return res.status(400).json({ success: false, message: "Payment could not be verified" });
    }

    let payment;
    try {
      payment = await fetchRazorpayPayment(razorpayPaymentId);
    } catch {
      return res.status(502).json({ success: false, message: "Payment provider unavailable" });
    }

    if (payment.orderId !== razorpayOrderId) {
      return res.status(400).json({ success: false, message: "Payment could not be verified" });
    }

    if (payment.status === "captured") {
      const outcome = await applyPaymentEvent({
        provider: "razorpay",
        eventId: `rzp-pay-${payment.id}`,
        kind: "paid",
        orderNumber,
        providerOrderId: razorpayOrderId,
        providerPaymentId: payment.id,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
      } as PaymentEvent);

      if (outcome.result === "rejected") {
        return res.status(409).json({
          success: false,
          message: "Payment could not be matched to this order. Please contact us.",
        });
      }
      if (outcome.result === "applied") {
        void notifyAfterPaymentEvent(outcome);
      }
      const updated = outcome.order as Record<string, unknown> | undefined;
      return res.status(200).json({
        success: true,
        data: {
          orderNumber,
          status: updated?.status,
          paymentStatus: updated?.paymentStatus,
        },
      });
    }

    if (payment.status === "authorized") {
      return res.status(202).json({
        success: true,
        data: { orderNumber, paymentStatus: "pending" },
        pending: true,
      });
    }

    return res.status(400).json({ success: false, message: "Payment could not be verified" });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to verify payment" });
  }
});

router.post("/stripe/confirm", paymentStartLimiter, optionalAuth, async (req: Request, res: Response) => {
  const body = asRecord(req.body);
  const orderNumber = body.orderNumber;
  const sessionId = body.sessionId;
  const lookupToken = body.lookupToken;

  if (
    typeof orderNumber !== "string" ||
    !/^AP-\d{5}$/.test(orderNumber) ||
    typeof sessionId !== "string" ||
    !sessionId
  ) {
    return res.status(400).json({ success: false, message: "Payment could not be verified" });
  }

  try {
    const order = await Order.findOne({ orderNumber });
    const ord = order as unknown as Record<string, unknown> | null;
    if (!order || !ord) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (ord.user) {
      if (!req.user || String(req.user.sub) !== String(ord.user)) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    } else {
      const ok = verifyOrderLookup(lookupToken, orderNumber, String(ord.customerEmail ?? ""));
      if (!ok) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    }

    let session;
    try {
      session = await retrieveCheckoutSession(sessionId);
    } catch {
      return res.status(502).json({ success: false, message: "Payment provider unavailable" });
    }

    if (session.orderNumber !== orderNumber) {
      return res.status(400).json({ success: false, message: "Payment could not be verified" });
    }

    if (session.paymentStatus === "paid") {
      const outcome = await applyPaymentEvent({
        provider: "stripe",
        eventId: `stripe-session-${sessionId}`,
        kind: "paid",
        orderNumber,
        providerOrderId: sessionId,
        providerPaymentId: session.paymentIntentId || sessionId,
        amountMinor: session.amountMinor,
        currency: session.currency,
      } as PaymentEvent);

      if (outcome.result === "rejected") {
        return res.status(409).json({
          success: false,
          message: "Payment could not be matched to this order. Please contact us.",
        });
      }
      if (outcome.result === "applied") {
        void notifyAfterPaymentEvent(outcome);
      }
      const updated = outcome.order as Record<string, unknown> | undefined;
      return res.status(200).json({
        success: true,
        data: {
          orderNumber,
          status: updated?.status,
          paymentStatus: updated?.paymentStatus,
        },
      });
    }

    return res.status(202).json({
      success: true,
      data: { orderNumber, paymentStatus: "pending" },
      pending: true,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to verify payment" });
  }
});

async function razorpayWebhook(req: Request, res: Response): Promise<void> {
  const secret = getEnv().RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    res.status(503).json({ success: false, message: "Webhook not configured" });
    return;
  }

  const rawBody: Buffer = Buffer.isBuffer(req.body)
    ? (req.body as Buffer)
    : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));

  const signature = req.headers["x-razorpay-signature"];
  if (!verifyWebhookSignature(rawBody, signature)) {
    res.status(400).json({ success: false });
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    res.status(400).json({ success: false });
    return;
  }

  const body = asRecord(payload);
  const event = typeof body.event === "string" ? body.event : "";
  const payloadObj = asRecord(body.payload);
  const paymentWrapper = asRecord(payloadObj.payment);
  const paymentEntity = asRecord(paymentWrapper.entity);

  let kind: "paid" | "failed" | null = null;
  if (event === "payment.captured" || event === "order.paid") kind = "paid";
  if (event === "payment.failed") kind = "failed";

  if (!kind) {
    res.status(200).json({ success: true, ignored: true });
    return;
  }

  const headerEventId = req.headers["x-razorpay-event-id"];
  const paymentId = typeof paymentEntity.id === "string" ? paymentEntity.id : "";
  const eventId =
    typeof headerEventId === "string" && headerEventId
      ? headerEventId
      : `rzp-${event}-${paymentId}`;

  let orderNumber: string | undefined;
  const notes = asRecord(paymentEntity.notes);
  if (typeof notes.orderNumber === "string") orderNumber = notes.orderNumber;

  const providerOrderId =
    typeof paymentEntity.order_id === "string" ? paymentEntity.order_id : undefined;

  if (!orderNumber && providerOrderId) {
    try {
      const found = await Order.findOne({ providerOrderId }).select("orderNumber");
      if (found) {
        const f = found as unknown as Record<string, unknown>;
        if (typeof f.orderNumber === "string") orderNumber = f.orderNumber;
      }
    } catch {
      void 0;
    }
  }

  const amountMinor = typeof paymentEntity.amount === "number" ? paymentEntity.amount : 0;
  const currency = typeof paymentEntity.currency === "string" ? paymentEntity.currency : "INR";

  const ev: PaymentEvent = {
    provider: "razorpay",
    eventId,
    kind,
    orderNumber,
    providerOrderId,
    providerPaymentId: paymentId || undefined,
    amountMinor,
    currency,
  };

  try {
    const outcome = await applyPaymentEvent(ev);
    if (outcome.result === "applied") {
      void notifyAfterPaymentEvent(outcome);
    }
    if (outcome.result === "rejected") {
      const on = orderNumber || "unknown";
      const msg = `[payments] razorpay ${outcome.reason} ${on}`;
      console.error(msg);
    }
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error("[payments] razorpay webhook error:", e && e.message);
  }

  res.status(200).json({ success: true });
}

async function stripeWebhook(req: Request, res: Response): Promise<void> {
  const secret = getEnv().STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    res.status(503).json({ success: false, message: "Webhook not configured" });
    return;
  }

  const rawBody: Buffer = Buffer.isBuffer(req.body)
    ? (req.body as Buffer)
    : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));

  const signature = req.headers["stripe-signature"];
  if (!verifyStripeSignature(rawBody, signature)) {
    res.status(400).json({ success: false });
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    res.status(400).json({ success: false });
    return;
  }

  const body = asRecord(payload);
  const type = typeof body.type === "string" ? body.type : "";
  const dataObj = asRecord(body.data);
  const session = asRecord(dataObj.object);

  let kind: "paid" | "failed" | null = null;
  if (type === "checkout.session.completed" && session.payment_status === "paid") kind = "paid";
  if (type === "checkout.session.async_payment_succeeded") kind = "paid";
  if (type === "checkout.session.async_payment_failed") kind = "failed";

  if (!kind) {
    res.status(200).json({ success: true, ignored: true });
    return;
  }

  const eventId = typeof body.id === "string" && body.id ? body.id : `stripe-${type}-${String(session.id ?? "")}`;

  const metadata = asRecord(session.metadata);
  const orderNumber = typeof metadata.orderNumber === "string" ? metadata.orderNumber : undefined;

  const providerOrderId = typeof session.id === "string" ? session.id : undefined;
  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : providerOrderId;
  const amountMinor = typeof session.amount_total === "number" ? session.amount_total : 0;
  const currency = typeof session.currency === "string" ? session.currency : "INR";

  const ev: PaymentEvent = {
    provider: "stripe",
    eventId,
    kind,
    orderNumber,
    providerOrderId,
    providerPaymentId: paymentIntentId,
    amountMinor,
    currency,
  };

  try {
    const outcome = await applyPaymentEvent(ev);
    if (outcome.result === "applied") {
      void notifyAfterPaymentEvent(outcome);
    }
    if (outcome.result === "rejected") {
      const on = orderNumber || "unknown";
      const msg = `[payments] stripe ${outcome.reason} ${on}`;
      console.error(msg);
    }
  } catch (err) {
    const e = err as { message?: unknown } | null;
    console.error("[payments] stripe webhook error:", e && e.message);
  }

  res.status(200).json({ success: true });
}

// Attach handler to router so server.ts can mount it before express.json.
(router as unknown as { razorpayWebhook: RequestHandler }).razorpayWebhook =
  razorpayWebhook as unknown as RequestHandler;
(router as unknown as { stripeWebhook: RequestHandler }).stripeWebhook =
  stripeWebhook as unknown as RequestHandler;

export = router;
