// Flip true/false here to turn a message on or off. Restart the backend after editing.
// WhatsApp also needs AUTHKEY_API_KEY + the AUTHKEY_WA_TEMPLATE_* ids (templates must be pre-approved in AuthKey).
export type Channel = "customerEmail" | "adminEmail" | "customerWhatsApp";
export type ChannelSwitches = Partial<Record<Channel, boolean>> & { required?: boolean; note?: string };
export const NOTIFICATIONS = {
  // ── Account ── (required = needed for the flow to work; cannot be switched off)
  "auth.signupVerify":       { customerEmail: true, required: true, note: "Verify-email link after sign-up" },
  "auth.resendVerify":       { customerEmail: true, required: true, note: "Resend verify link" },
  "auth.passwordResetLink":  { customerEmail: true, required: true, note: "Forgot-password link" },
  "auth.welcome":            { customerEmail: false, note: "After the email is verified" },
  "auth.passwordChanged":    { customerEmail: true,  note: "After a password reset" },
  "auth.adminLogin":         { adminEmail: true,     note: "Security alert when an admin signs in" },
  "auth.otp":                { customerWhatsApp: true, required: true, note: "Login/signup code (AuthKey template AUTHKEY_OTP_TEMPLATE_ID)" },
  // ── Orders ──
  "order.created":              { customerEmail: true, adminEmail: true, customerWhatsApp: false },
  "order.cancelledByCustomer":  { customerEmail: true, adminEmail: true, customerWhatsApp: false },
  "order.paymentReceived":      { customerEmail: true, adminEmail: true, customerWhatsApp: false },
  "order.paymentFailed":        { customerEmail: true, adminEmail: true, customerWhatsApp: false },
  "order.status.confirmed":     { customerEmail: true,  customerWhatsApp: false },
  "order.status.processing":    { customerEmail: true,  customerWhatsApp: false },
  "order.status.shipped":       { customerEmail: true,  customerWhatsApp: false },
  "order.status.delivered":     { customerEmail: true,  customerWhatsApp: false },
  "order.status.cancelled":     { customerEmail: true,  customerWhatsApp: false },
  "order.status.payment_failed":{ customerEmail: true,  customerWhatsApp: false },
  "order.status.refunded":      { customerEmail: true,  adminEmail: true, customerWhatsApp: false },
  "order.stockRestored":        { adminEmail: false, note: "not built yet" },
  "contact.received":           { adminEmail: true, customerEmail: true, note: "Contact form: team copy + customer acknowledgement" },
} as const satisfies Record<string, ChannelSwitches>;
export type NotifyEvent = keyof typeof NOTIFICATIONS;
/** true when the event's channel is on (required events are always on). Unknown event → false. */
export function isEnabled(event: string, channel: Channel): boolean {
  const entry = (NOTIFICATIONS as Record<string, ChannelSwitches>)[event];
  if (!entry) return false;
  // A required event is always on, but only for the channels it defines.
  if (entry.required === true) return entry[channel] !== undefined;
  return entry[channel] === true;
}