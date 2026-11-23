import { isEnabled } from "../config/notifications";
import { sendContactTeamEmail, sendContactAckEmail } from "./mailer";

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

export async function notifyContactReceived(doc: unknown): Promise<void> {
  const msg = (doc ?? {}) as ContactMsg;
  const tasks: Promise<unknown>[] = [];

  if (isEnabled("contact.received", "adminEmail")) {
    tasks.push(
      sendContactTeamEmail(msg).then((result) => {
        const r = result as { sent?: boolean; skipped?: boolean; error?: unknown } | null;
        if (r && r.sent === false && !r.skipped) {
          console.error("[contact-notifications] team email failed:", r.error ?? "unknown error");
        }
      }).catch((err: unknown) => {
        const e = err as { code?: unknown; message?: unknown } | null;
        console.error("[contact-notifications] team email failed:", (e && (e.code ?? e.message)) ?? "UNKNOWN_ERROR");
      })
    );
  }

  if (isEnabled("contact.received", "customerEmail")) {
    tasks.push(
      sendContactAckEmail(msg).then((result) => {
        const r = result as { sent?: boolean; skipped?: boolean; error?: unknown } | null;
        if (r && r.sent === false && !r.skipped) {
          console.error("[contact-notifications] ack email failed:", r.error ?? "unknown error");
        }
      }).catch((err: unknown) => {
        const e = err as { code?: unknown; message?: unknown } | null;
        console.error("[contact-notifications] ack email failed:", (e && (e.code ?? e.message)) ?? "UNKNOWN_ERROR");
      })
    );
  }

  await Promise.allSettled(tasks);
}
