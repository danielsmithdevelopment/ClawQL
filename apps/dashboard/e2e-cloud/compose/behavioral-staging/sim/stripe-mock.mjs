#!/usr/bin/env node
/** Throwaway Stripe test-mode stand-in for Launch billing rows. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_STRIPE_MOCK_PORT ?? "12111");
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() || "whsec_throwaway";
const customers = new Map();
const checkouts = new Map();
const events = new Map();
const invoices = [];
const refunds = [];
let usageCalls = 0;

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readRaw(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function verifyStripeSignature(payload, header) {
  if (!header || header === "forged") return false;
  const parts = Object.fromEntries(
    String(header)
      .split(",")
      .map((p) => p.trim().split("="))
      .filter((p) => p.length === 2),
  );
  if (!parts.t || !parts.v1) return false;
  const expected = createHmac("sha256", webhookSecret).update(`${parts.t}.${payload}`).digest("hex");
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
  } catch {
    return false;
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (req.method === "GET" && url.pathname === "/healthz") {
    json(res, 200, { ok: true, service: "stripe-mock" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/events/inbound/stripe") {
    const raw = await readRaw(req);
    const sig = req.headers["stripe-signature"];
    if (!verifyStripeSignature(raw, sig)) {
      json(res, 400, { error: "invalid_signature" });
      return;
    }
    let event = {};
    try {
      event = JSON.parse(raw || "{}");
    } catch {
      event = {};
    }
    const id = event.id || `evt_${events.size + 1}`;
    const replay = events.has(id);
    events.set(id, event);
    json(res, 200, { received: true, id, replay });
    return;
  }

  if (req.method === "POST" && (url.pathname === "/payments/checkout/session" || url.pathname === "/checkout/session")) {
    const raw = await readRaw(req);
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      body = {};
    }
    const plan = String(body.plan || body.checkoutPlan || "pro");
    const id = `cs_test_${checkouts.size + 1}`;
    const session = {
      id,
      object: "checkout.session",
      url: `http://127.0.0.1:${port}/checkout/${id}?plan=${encodeURIComponent(plan)}`,
      status: "open",
      plan,
      success_url: body.successUrl,
      cancel_url: body.cancelUrl,
    };
    checkouts.set(id, session);
    json(res, 200, { url: session.url, id: session.id, plan });
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/checkout/")) {
    const id = url.pathname.split("/")[2];
    const session = checkouts.get(id);
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<html><body data-testid="stripe-checkout"><h1>Stripe Checkout (throwaway)</h1><p>plan=${session?.plan || "unknown"}</p><a href="${session?.success_url || "/"}">Pay</a></body></html>`,
    );
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const id = `cs_test_${checkouts.size + 1}`;
    const session = {
      id,
      object: "checkout.session",
      url: `http://127.0.0.1:${port}/checkout/${id}`,
      status: "open",
    };
    checkouts.set(id, session);
    json(res, 200, session);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/customers") {
    const id = `cus_test_${customers.size + 1}`;
    const customer = { id, object: "customer" };
    customers.set(id, customer);
    json(res, 200, customer);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
    json(res, 200, { id: "bps_test_1", url: `http://127.0.0.1:${port}/portal` });
    return;
  }
  if (req.method === "GET" && url.pathname === "/v1/invoices") {
    json(res, 200, { object: "list", data: invoices });
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/refunds") {
    const refund = { id: `re_test_${refunds.length + 1}`, object: "refund", status: "succeeded" };
    refunds.push(refund);
    json(res, 200, refund);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/invoiceitems") {
    usageCalls += 1;
    json(res, 200, { id: `ii_test_${usageCalls}`, object: "invoiceitem" });
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/v1/")) {
    json(res, 200, { object: "list", data: [] });
    return;
  }
  json(res, 404, { error: { message: "stripe-mock: not found" } });
}).listen(port, "127.0.0.1", () => {
  console.error(`[stripe-mock] http://127.0.0.1:${port}`);
});
