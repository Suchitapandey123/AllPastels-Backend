const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
require("dotenv").config();

const authRoutes = require("./routes/auth");
const orderRoutes = require("./routes/orders");
const productRoutes = require("./routes/products");
const cartRoutes = require("./routes/cart");
const couponRoutes = require("./routes/coupons");
const settingRoutes = require("./routes/settings");
const uploadRoutes = require("./routes/uploads");

const app = express();
const PORT = process.env.PORT || 5000;
const NODE_ENV = process.env.NODE_ENV || "development";

function parseCorsOrigins() {
  const raw = process.env.CORS_ORIGINS || "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const allowedOrigins = parseCorsOrigins();

if (NODE_ENV === "production" && allowedOrigins.length === 0) {
  console.error(
    "CORS_ORIGINS is not set. Production deployment is blocked until the real production frontend origin is supplied."
  );
  process.exit(1);
}

if (allowedOrigins.length === 0) {
  console.warn(
    "CORS_ORIGINS is not set. Defaulting to http://localhost:3000 for development only."
  );
}

const effectiveOrigins =
  allowedOrigins.length > 0 ? allowedOrigins : ["http://localhost:3000"];

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow non-browser clients with no origin
      if (!origin) return callback(null, true);
      if (effectiveOrigins.includes(origin)) return callback(null, true);
      // Deny silently (no CORS headers) without crashing the request
      return callback(null, false);
    },
    credentials: true,
  })
);
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "AllPastels backend is running!",
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "API is healthy",
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/products", productRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/settings", settingRoutes);
app.use("/api/uploads", uploadRoutes);

// Frontend API configuration: frontend uses NEXT_PUBLIC_API_URL per environment
// (e.g. local http://localhost:5000). Production backend URL must be supplied
// in the frontend project; email delivery remains unconfigured/deferred.

async function startServer() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(
      "MONGODB_URI is not set. Supply a rotated URI after credential rotation. Server not started."
    );
    process.exit(1);
  }
  try {
    await mongoose.connect(uri);
    console.log("MongoDB connected successfully!");

    app.listen(PORT, () => {
      console.log(`AllPastels backend running on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

module.exports = app;
