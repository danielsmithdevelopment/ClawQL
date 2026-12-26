/**
 * x402 / MPP commerce discovery probe — parity with apps/docs/src/app/api/v1.
 * Always returns HTTP 402 with PAYMENT-REQUIRED headers (docs site does not settle).
 */

import { applyDirectHostRobots, publicOrigin } from "../request-origin.ts";

const DEFAULTS = {
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  amount: "1000",
};

/** UTF-8-safe base64 (descriptions may include non-Latin1 punctuation). */
function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function b64(s: string): string {
  return bytesToB64(new TextEncoder().encode(s));
}

function b64url(s: string): string {
  return b64(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function paymentRequired(requestUrl: string) {
  return {
    x402Version: 2,
    error: "Payment required",
    resource: {
      url: requestUrl,
      description:
        "Ontologiql docs commerce discovery probe — demonstrates x402 v2 PAYMENT-REQUIRED for agent scanners.",
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: DEFAULTS.network,
        amount: DEFAULTS.amount,
        asset: DEFAULTS.asset,
        payTo: DEFAULTS.payTo,
        maxTimeoutSeconds: 300,
        extra: { name: "USDC", version: "2" },
      },
    ],
  };
}

function commerce402Headers(requestUrl: string, origin: string): HeadersInit {
  const required = paymentRequired(requestUrl);
  const offers = [
    {
      intent: "charge",
      method: "x402",
      amount: DEFAULTS.amount,
      currency: DEFAULTS.asset,
      description:
        "Low-cost x402 gateway probe priced at $0.001 USDC on Base Sepolia.",
    },
    {
      intent: "charge",
      method: "stripe",
      amount: null,
      currency: "usd",
      description: "Stripe subscription or metered billing for Ontologiql plans.",
    },
  ];
  const challenges = offers.map((offer, index) => ({
    id: `docs-chal-${index}`,
    intent: offer.intent ?? "charge",
    method: offer.method,
    amount: offer.amount ?? null,
    currency: offer.currency,
    resource: "/api/v1",
    description: offer.description,
  }));
  // MPP challenge: WWW-Authenticate + JSON body only (not Payment-Required —
  // that name collides with PAYMENT-REQUIRED under case-insensitive Headers).
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "WWW-Authenticate": `Payment challenge="${b64url(JSON.stringify({ challenges }))}", x402`,
    "PAYMENT-REQUIRED": b64(JSON.stringify(required)),
    "Access-Control-Expose-Headers":
      "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Payment-Receipt, WWW-Authenticate, Authorization",
    "X-ClawQL-Docs-Origin": origin,
  };
}

function paymentRequiredBody(origin: string, requestUrl: string) {
  const required = paymentRequired(requestUrl);
  const first = required.accepts[0];
  const challenges = [
    {
      id: "docs-chal-0",
      intent: "charge",
      method: "x402",
      amount: DEFAULTS.amount,
      currency: DEFAULTS.asset,
      resource: "/api/v1",
      description:
        "Low-cost x402 gateway probe priced at $0.001 USDC on Base Sepolia.",
    },
    {
      id: "docs-chal-1",
      intent: "charge",
      method: "stripe",
      amount: null,
      currency: "usd",
      resource: "/api/v1",
      description: "Stripe subscription or metered billing for Ontologiql plans.",
    },
  ];
  return {
    type: "https://paymentauth.org/problems/payment-required",
    title: "Payment Required",
    status: 402,
    detail: "Payment is required.",
    protocol: "x402",
    error: "payment_required",
    message:
      "Ontologiql docs commerce discovery probe — retry with PAYMENT-SIGNATURE or Authorization: Payment after settling.",
    x402Probe: {
      tier: "discovery",
      amountUsd: "0.001",
      amountAtomic: first?.amount ?? "1000",
      network: first?.network,
      documentation: `${origin}/payments/clawql-payments`,
    },
    x402: required,
    payment: challenges.map((challenge) => ({
      protocol: challenge.method,
      challenge,
    })),
  };
}

function withOriginHeaders(
  request: Request,
  base: HeadersInit,
): Headers {
  const { viaProxy } = publicOrigin(request);
  const headers = new Headers(base);
  applyDirectHostRobots(headers, viaProxy);
  return headers;
}

export async function onRequestGet(context: { request: Request }) {
  const url = new URL(context.request.url);
  const { origin } = publicOrigin(context.request);
  const requestUrl = `${origin}${url.pathname}`;
  return new Response(JSON.stringify(paymentRequiredBody(origin, requestUrl)), {
    status: 402,
    headers: withOriginHeaders(context.request, commerce402Headers(requestUrl, origin)),
  });
}

export async function onRequestHead(context: { request: Request }) {
  const url = new URL(context.request.url);
  const { origin } = publicOrigin(context.request);
  const requestUrl = `${origin}${url.pathname}`;
  return new Response(null, {
    status: 402,
    headers: withOriginHeaders(context.request, commerce402Headers(requestUrl, origin)),
  });
}
