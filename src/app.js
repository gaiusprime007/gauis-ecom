import "dotenv/config";
import express from "express";
import cors from "cors";
import swaggerUi from "swagger-ui-express";
import swaggerSpec from "./configs/swagger.js";

import authRoutes from "./modules/auth/auth.routes.js";
import userRoutes from "./modules/users/users.routes.js";
import addressesRoutes from "./modules/addresses/addresses.routes.js";
import categoriesRoutes from "./modules/catalog/categories/categories.routes.js";
import productsRoutes from "./modules/catalog/products/products.routes.js";
import inventoryRoutes from "./modules/inventory/inventory.routes.js";
import cartRoutes from "./modules/cart/cart.routes.js";
import checkoutRoutes from "./modules/checkout/checkout.routes.js";
import ordersRoutes from "./modules/orders/orders.routes.js";
import paymentsRoutes from "./modules/payments/payments.routes.js";
import payoutsRoutes from "./modules/payouts/payouts.routes.js";
import adminRoutes from "./modules/admin/admin.routes.js";
import mediaRoutes from "./modules/media/media.routes.js";
import notificationsRoutes from "./modules/notifications/notifications.routes.js";
import zonesRoutes from "./modules/delivery/zones.routes.js";
import reportsRoutes from "./modules/reports/reports.routes.js";
import settlementsRoutes from "./modules/settlements/settlements.routes.js";
import healthRoutes from "./routes/health.js";
import localDriver from "./lib/storage/local.driver.js";
import { storageDriverName } from "./lib/storage/index.js";



const app = express();

// Behind a proxy (Render, nginx, Cloudflare) every request arrives from the
// proxy's address, so rate limiting would count the whole world as one
// client. TRUST_PROXY tells Express to read the real IP from X-Forwarded-For.
// Off by default — enabling it when NOT behind a proxy lets a client spoof
// that header and bypass the limits.
if (process.env.TRUST_PROXY) {
  app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);
}

// ─── CORS ────────────────────────────────────────────────────────────────
// Was wide open to every origin. Browsers are the only callers that CORS
// governs, and the only browser client is the super-admin console — so the
// allowlist is that, driven by env for each environment.
//
// The mobile apps are unaffected: native HTTP isn't subject to CORS.
// Leaving CORS_ORIGINS unset keeps the old permissive behaviour, which is
// convenient locally but must be set in production.
const allowedOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      // No Origin header: curl, a mobile app, or a server-to-server call
      // (Paystack's webhook). Not a browser, so CORS doesn't apply.
      if (!origin) return cb(null, true);
      if (!allowedOrigins.length) return cb(null, true); // unset → permissive
      if (allowedOrigins.includes(origin)) return cb(null, true);
      return cb(new Error(`Origin ${origin} is not allowed`));
    },
    credentials: true,
  })
);
// Capture the raw body so the Paystack webhook signature can be verified.
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Swagger Documentation
app.use("/api/docs", swaggerUi.serve);
app.get("/api/docs", swaggerUi.setup(swaggerSpec, { explorer: true }));

// Serve locally-stored uploads. No-op when STORAGE_DRIVER=s3 (files are then
// served by S3/CloudFront and this route is never hit).
if (storageDriverName === "local") {
  app.use(
    "/uploads",
    express.static(localDriver.root, {
      maxAge: "1y",
      immutable: true,
      index: false,
      dotfiles: "deny",
    })
  );
}

app.use("/health", healthRoutes);

app.use("/auth", authRoutes);
app.use("/users", userRoutes);
app.use("/addresses", addressesRoutes);
app.use("/categories", categoriesRoutes);
app.use("/products", productsRoutes);
app.use("/inventory", inventoryRoutes);
app.use("/cart", cartRoutes);
app.use("/checkout", checkoutRoutes);
app.use("/orders", ordersRoutes);
app.use("/payments", paymentsRoutes);
app.use("/payouts", payoutsRoutes);
app.use("/admin", adminRoutes);
app.use("/media", mediaRoutes);
app.use("/settlements", settlementsRoutes);
app.use("/notifications", notificationsRoutes);
app.use("/delivery", zonesRoutes);
app.use("/reports", reportsRoutes);


app.use((err, req, res, next) => {
  console.error(err);

  // Zod rejections are bad input, not server faults: answer 400 with the first
  // issue's message so clients can show it, instead of a 500 carrying a raw
  // serialized issue array.
  if (err?.name === "ZodError" && Array.isArray(err.issues)) {
    const issue = err.issues[0];
    return res.status(400).json({
      success: false,
      message: issue?.message || "Invalid request.",
      field: issue?.path?.join(".") || undefined,
    });
  }

  const status = err.status || 500;
  res.status(status).json({
    success: false,
    message: err.message || "Server error",
    // Checkout attaches which farms can't deliver, so the app can point at
    // the exact items rather than just showing the sentence.
    ...(err.unavailable_farms ? { unavailable_farms: err.unavailable_farms } : {}),
    // The reference of a paid-but-not-yet-placed charge, so the app can
    // finish that one instead of starting a second.
    ...(err.pending_reference ? { pending_reference: err.pending_reference } : {}),
  });
});

export default app;


