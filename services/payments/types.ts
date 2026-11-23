export type ProviderName = "razorpay" | "stripe";

export type PaymentEvent = {
  provider: ProviderName;
  eventId: string;
  kind: "paid" | "failed";
  orderNumber?: string;
  providerOrderId?: string;
  providerPaymentId?: string;
  amountMinor: number;
  currency: string;
  note?: string;
};
