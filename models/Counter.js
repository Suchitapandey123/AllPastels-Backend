const mongoose = require("mongoose");

// Atomic sequence for AP-xxxxx order numbers.
// _id: sequence name (e.g. "orderNumber"), seq: last issued value.
const counterSchema = new mongoose.Schema({
  _id: {
    type: String,
    required: true,
  },
  seq: {
    type: Number,
    default: 0,
    min: 0,
  },
});

module.exports = mongoose.model("Counter", counterSchema);
