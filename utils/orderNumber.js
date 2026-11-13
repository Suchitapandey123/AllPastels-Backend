const Counter = require("../models/Counter");

const ORDER_PREFIX = "AP-";
const ORDER_DIGITS = 5;
const ORDER_MAX = 99999; // five-digit capacity: AP-00001 to AP-99999

function formatOrderNumber(seq) {
  return `${ORDER_PREFIX}${String(seq).padStart(ORDER_DIGITS, "0")}`;
}

async function getNextOrderNumber(session = null) {
  const options = { new: true, upsert: true };
  if (session) options.session = session;

  const counter = await Counter.findOneAndUpdate(
    { _id: "orderNumber" },
    { $inc: { seq: 1 } },
    options
  );

  if (counter.seq > ORDER_MAX) {
    const err = new Error(
      "Order number capacity exhausted. Manual expansion requires explicit approval; format must not change silently."
    );
    err.code = "ORDER_CAPACITY_EXHAUSTED";
    throw err;
  }

  return formatOrderNumber(counter.seq);
}

module.exports = { getNextOrderNumber, formatOrderNumber, ORDER_MAX };
