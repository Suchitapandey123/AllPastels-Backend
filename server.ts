import "dotenv/config";

import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import helmet from "helmet";

import { getEnv, assertBootEnv } from "./config/env";
import authRoutes = require("./routes/auth");
import authGoogleRoutes = require("./routes/authGoogle");
import authOtpRoutes = require("./routes/authOtp");
import addressRoutes = require("./routes/addresses");
import orderRoutes = require("./routes/orders");
import productRoutes = require("./routes/products");
import collectionRoutes = require("./routes/collections");
import inventoryRoutes = require("./routes/inventory");
import cartRoutes = require("./routes/cart");
import wishlistRoutes = require("./routes/wishlist");
import reviewRoutes = require("./routes/reviews");
import couponRoutes = require("./routes/coupons");
import settingRoutes = require("./routes/settings");
import uploadRoutes = require("./routes/uploads");
import contactRoutes = require("./routes/contact");
import paymentRoutes = require("./routes/payments");
import { notFoundHandler, errorHandler } from "./middleware/errors";

mongoose.set("sanitizeFilter", true);
mongoose.set("strictQuery", true);

const app = express();
app.use(helmet());
app.disable("x-powered-by");
// Client IP comes from middleware/clientIp.ts which trusts X-Forwarded-For
// only when X-Proxy-Secret matches PROXY_SHARED_SECRET — so Express must NOT
// trust proxies itself.
app.set("trust proxy", false);

const PORT = getEnv().PORT;
const NODE_ENV = getEnv().NODE_ENV;

function parseCorsOrigins() {
  const raw = getEnv().CORS_ORIGINS || "";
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
app.post(
  "/api/payments/razorpay/webhook",
  express.raw({ type: "*/*", limit: "200kb" }),
  (paymentRoutes as unknown as { razorpayWebhook: express.RequestHandler }).razorpayWebhook
);
app.post(
  "/api/payments/stripe/webhook",
  express.raw({ type: "*/*", limit: "200kb" }),
  (paymentRoutes as unknown as { stripeWebhook: express.RequestHandler }).stripeWebhook
);
app.use(express.json({ limit: "100kb" }));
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
app.use("/api/auth", authGoogleRoutes);
app.use("/api/auth", authOtpRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/products", productRoutes);
app.use("/api/collections", collectionRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api", reviewRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/settings", settingRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/payments", paymentRoutes);

// Frontend API configuration: frontend uses NEXT_PUBLIC_API_URL per environment
// (e.g. local http://localhost:5000). Production backend URL must be supplied
// in the frontend project; email delivery remains unconfigured/deferred.

app.use(notFoundHandler);
app.use(errorHandler);

async function startServer() {
  try {
    assertBootEnv();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const uri = getEnv().MONGODB_URI;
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
    console.error("MongoDB connection failed:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (require.main === module) {
  void startServer();
}

export = app;