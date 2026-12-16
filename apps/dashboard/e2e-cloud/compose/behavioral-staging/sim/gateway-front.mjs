#!/usr/bin/env node
/** Front proxy for the throwaway console gateway URL. */
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_FRONT_PORT ?? "18082");
const infer = process.env.CLAWQL_INFERENCE_UPSTREAM?.trim() || "http://127.0.0.1:18085";
const stripe = "http://127.0.0.1:12111";
const payments = process.env.CLAWQL_PAYMENTS_UPSTREAM?.trim() || "http://127.0.0.1:18086";

createServer(async (req, res) => {
  const url = req.url ?? "/";
  const paymentsPath =
    url.startsWith("/events/inbound/stripe") ||
    url.startsWith("/payments") ||
    url.startsWith("/billing/checkout");
  const stripePath =
    url.startsWith("/billing") ||
    url.startsWith("/v1/checkout") ||
    url.startsWith("/checkout") ||
    url.startsWith("/portal");
  const targetBase = paymentsPath ? payments : stripePath ? stripe : infer;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v || k === "host" || k === "connection" || k === "content-length") continue;
      headers[k] = Array.isArray(v) ? v.join(",") : v;
    }
    if (!headers["content-type"]) headers["content-type"] = "application/json";
    const upstream = await fetch(`${targetBase}${url}`, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const outHeaders = {
      "content-type": upstream.headers.get("content-type") || "application/json",
    };
    const retry = upstream.headers.get("retry-after");
    if (retry) outHeaders["retry-after"] = retry;
    res.writeHead(upstream.status, outHeaders);
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    const message = err instanceof Error ? err.message : "upstream unavailable";
    res.end(JSON.stringify({ error: message }));
  }
}).listen(port, "127.0.0.1", () => {
  console.error(`[gateway-front] http://127.0.0.1:${port}`);
});
