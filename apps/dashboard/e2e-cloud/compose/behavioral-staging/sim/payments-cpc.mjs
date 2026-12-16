#!/usr/bin/env node
/** CPC checkout + Stripe webhook consumer for the throwaway staging stack. */
import express from "express";
import rateLimit from "express-rate-limit";
import { attachProvisioningRoutes, verifyAndProcessStripeWebhook } from "clawql-payments";

const port = Number(process.env.CLAWQL_PAYMENTS_PORT ?? "18086");
const app = express();

const stripeWebhookRateLimit = rateLimit({
  windowMs: 60_000,
  max: Number.parseInt(process.env.CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN ?? "120", 10) || 120,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({ error: "rate limit exceeded" });
  },
});

app.post(
  "/events/inbound/stripe",
  stripeWebhookRateLimit,
  express.raw({ type: "*/*" }),
  async (req, res) => {
    const signature = String(req.header("stripe-signature") ?? "");
    const payload = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""));
    try {
      const result = await verifyAndProcessStripeWebhook({
        payload,
        signature,
        secret: process.env.STRIPE_WEBHOOK_SECRET?.trim() || "whsec_throwaway",
        env: process.env,
      });
      res.status(200).json({ received: true, ...result });
    } catch (err) {
      const message =
        (err && typeof err === "object" && "reason" in err && String(err.reason)) ||
        (err instanceof Error ? err.message : "") ||
        String(err);
      console.error("[payments-cpc] webhook failed", message);
      const status = /signature|Stripe-Signature/i.test(message) ? 400 : 500;
      res.status(status).json({ error: message || "webhook failed" });
    }
  }
);

app.use(express.json({ limit: "1mb" }));
attachProvisioningRoutes(app, { env: process.env });

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, service: "payments-cpc" });
});

app.listen(port, "127.0.0.1", () => {
  console.error(`[payments-cpc] http://127.0.0.1:${port}`);
});
