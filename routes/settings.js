const express = require("express");
const {
  getCheckoutSettings,
  validateCheckoutSettingsInput,
} = require("../utils/pricing");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();

// GET /api/settings/checkout — public. Exposes the live shipping and tax rules
// so the frontend can pre-quote; the authoritative values are still applied
// server-side at checkout time.
router.get("/checkout", async (req, res) => {
  try {
    const settings = await getCheckoutSettings();
    return res.json({
      success: true,
      data: {
        shipping: settings.shipping,
        tax: settings.tax,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to load checkout settings" });
  }
});

// PUT /api/settings/checkout — admin update of shipping/tax rules. Fail fast
// so pricing rules change as one atomic document update.
router.put("/checkout", requireAdmin, async (req, res) => {
  const result = validateCheckoutSettingsInput(req.body);
  if (result.error) {
    return res.status(400).json({ success: false, message: result.error });
  }
  if (Object.keys(result.values).length === 0) {
    return res.status(400).json({ success: false, message: "At least one field group (shipping/tax) is required" });
  }
  try {
    const settings = await getCheckoutSettings();
    if (result.values.shipping) {
      settings.shipping = result.values.shipping;
    }
    if (result.values.tax) {
      settings.tax = result.values.tax;
    }
    const saved = await settings.save();
    return res.json({
      success: true,
      data: { shipping: saved.shipping, tax: saved.tax },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to update checkout settings" });
  }
});

module.exports = router;
