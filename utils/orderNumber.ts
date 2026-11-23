import Counter = require("../models/Counter");
import type { ClientSession } from "mongoose";

const ORDER_PREFIX = "AP-";
const ORDER_DIGITS = 5;
export const ORDER_MAX = 99999; // five-digit capacity: AP-00001 to AP-99999

export function formatOrderNumber(seq: number): string {
  return `${ORDER_PREFIX}${String(seq).padStart(ORDER_DIGITS, "0")}`;
}

export async function getNextOrderNumber(session: ClientSession | null = null): Promise<string> {
  const options: { new: true; upsert: true; session?: ClientSession } = { new: true, upsert: true };
  if (session) options.session = session;

  const counter = await Counter.findOneAndUpdate(
    { _id: "orderNumber" },
    { $inc: { seq: 1 } },
    options
  );

  if (!counter) throw new Error("Order counter unavailable");

  if (counter.seq > ORDER_MAX) {
    const err = new Error(
      "Order number capacity exhausted. Manual expansion requires explicit approval; format must not change silently."
    );
    (err as Error & { code?: string }).code = "ORDER_CAPACITY_EXHAUSTED";
    throw err;
  }

  return formatOrderNumber(counter.seq);
}