#!/usr/bin/env node
import { repoRoot, runtimeDir, evidenceDir, dashboardPackageJson, chromeExecutable } from "./paths.mjs";
/** Front proxy: /v1 -> inference, /events and /billing and /payments -> stripe, else inference. */
import { createServer } from "node:http";

const port = Number(process.env.CLAWQL_FRONT_PORT ?? "18082");
const infer = "http://127.0.0.1:18081";
const stripe = "http://127.0.0.1:12111";

createServer(async (req, res) => {
  const url = req.url ?? "/";
  const stripePath =
    url.startsWith("/events") || url.startsWith("/billing") || url.startsWith("/payments") || url.startsWith("/v1/checkout") || url.startsWith("/checkout");
  const targetBase = stripePath ? stripe : infer;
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
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
    });
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(err) }));
  }
}).listen(port, "127.0.0.1", () => {
  console.error(`[gateway-front] http://127.0.0.1:${port}`);
});
