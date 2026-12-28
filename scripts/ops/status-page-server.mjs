#!/usr/bin/env node
/**
 * T31 Step 4 — Standalone Independent Status Page Server.
 *
 * Runs with ZERO product dependencies (no Postgres, NATS, Vault, or console/gateway
 * runtime required) in an isolated cluster, namespace, or VM so it remains reachable
 * during a complete product outage.
 *
 * Environment variables:
 *   STATUS_PAGE_HOST              Bind host (default: 0.0.0.0)
 *   STATUS_PAGE_PORT              Bind port (default: 3090)
 *   STATUS_CONSOLE_URL            Console origin (e.g. https://cloud.ontologiql.com)
 *   STATUS_GATEWAY_URL            Gateway origin (e.g. https://cloud.ontologiql.com)
 *   STATUS_CHAT_PROBE_URL         Optional dedicated chat probe URL
 *   STATUS_RUNNER_PROBE_URL       Optional dedicated runner connection probe URL
 *   STATUS_BILLING_PROBE_URL      Optional dedicated billing probe URL
 *   STATUS_PROBE_TIMEOUT_MS       Per-probe timeout in ms (default: 3000)
 *   STATUS_PAGE_TITLE             Page title (default: Ontologiql System Status)
 */

import { createServer } from "node:http";

const host = process.env.STATUS_PAGE_HOST?.trim() || "0.0.0.0";
const port = Number.parseInt(process.env.STATUS_PAGE_PORT?.trim() || "3090", 10);
const consoleBase = (process.env.STATUS_CONSOLE_URL?.trim() || "http://127.0.0.1:3040").replace(
  /\/$/,
  ""
);
const gatewayBase = (process.env.STATUS_GATEWAY_URL?.trim() || "http://127.0.0.1:8080").replace(
  /\/$/,
  ""
);
const timeoutMs = Number.parseInt(process.env.STATUS_PROBE_TIMEOUT_MS?.trim() || "3000", 10);
const title = process.env.STATUS_PAGE_TITLE?.trim() || "Ontologiql System Status";

const probes = [
  { id: "console", name: "Console", url: `${consoleBase}/api/k8s/health` },
  {
    id: "chat",
    name: "Chat",
    url: process.env.STATUS_CHAT_PROBE_URL?.trim() || `${consoleBase}/api/status`,
    jsonBooleanField: process.env.STATUS_CHAT_PROBE_URL?.trim() ? undefined : "chat",
  },
  { id: "gateway", name: "Gateway", url: `${gatewayBase}/healthz` },
  {
    id: "runner_connections",
    name: "Runner Connections",
    url: process.env.STATUS_RUNNER_PROBE_URL?.trim() || `${consoleBase}/api/status`,
    jsonBooleanField: process.env.STATUS_RUNNER_PROBE_URL?.trim()
      ? undefined
      : "runnerConnections",
  },
  {
    id: "billing",
    name: "Billing",
    url: process.env.STATUS_BILLING_PROBE_URL?.trim() || `${consoleBase}/api/status`,
    jsonBooleanField: process.env.STATUS_BILLING_PROBE_URL?.trim() ? undefined : "billingWebhooks",
  },
];

async function probeOne(probe) {
  const started = performance.now();
  const checkedAt = new Date().toISOString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(probe.url, {
      method: "GET",
      headers: { accept: "application/json, text/plain;q=0.8" },
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - started);
    if (!res.ok) {
      return {
        id: probe.id,
        name: probe.name,
        status: res.status >= 500 ? "outage" : "degraded",
        httpStatus: res.status,
        latencyMs,
        checkedAt,
        reason: `http_${res.status}`,
      };
    }
    if (probe.jsonBooleanField) {
      const body = await res.json().catch(() => null);
      if (!body || body[probe.jsonBooleanField] !== true) {
        return {
          id: probe.id,
          name: probe.name,
          status: "outage",
          httpStatus: res.status,
          latencyMs,
          checkedAt,
          reason: `field_${probe.jsonBooleanField}_false`,
        };
      }
    }
    return {
      id: probe.id,
      name: probe.name,
      status: latencyMs > 2000 ? "degraded" : "operational",
      httpStatus: res.status,
      latencyMs,
      checkedAt,
      reason: "ok",
    };
  } catch (err) {
    return {
      id: probe.id,
      name: probe.name,
      status: "outage",
      httpStatus: null,
      latencyMs: Math.round(performance.now() - started),
      checkedAt,
      reason: err?.name === "AbortError" ? "timeout" : "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function overallStatus(components) {
  const outages = components.filter((c) => c.status === "outage").length;
  const degraded = components.filter((c) => c.status === "degraded").length;
  if (outages === components.length || outages >= 3) return "major_outage";
  if (outages > 0 || degraded > 0) return "degraded";
  return "operational";
}

function labelFor(s) {
  if (s === "operational") return "Operational";
  if (s === "degraded") return "Degraded Performance";
  if (s === "major_outage") return "Major Outage";
  return "Outage";
}

function colorFor(s) {
  if (s === "operational") return "#15803d";
  if (s === "degraded") return "#b45309";
  return "#b91c1c";
}

const server = createServer(async (req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, independent: true, time: new Date().toISOString() }));
    return;
  }
  if (path === "/status.json" || path === "/") {
    const components = await Promise.all(probes.map(probeOne));
    const snapshot = {
      overall: overallStatus(components),
      generatedAt: new Date().toISOString(),
      components,
    };
    if (path === "/status.json") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(snapshot));
      return;
    }
    const rows = components
      .map(
        (c) =>
          `<li style="display:flex;justify-content:space-between;align-items:center;padding:14px 18px;background:#1e293b;border-radius:10px"><div><strong>${escapeHtml(c.name)}</strong><div style="font-size:12px;color:#94a3b8;margin-top:4px">Latency: ${c.latencyMs} ms · Checked: ${escapeHtml(c.checkedAt)}</div></div><span style="padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;color:#fff;background:${colorFor(c.status)}">${escapeHtml(labelFor(c.status))}</span></li>`
      )
      .join("\n");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;margin:0;background:#0f172a;color:#f8fafc"><main style="max-width:720px;margin:40px auto;padding:24px"><h1>${escapeHtml(title)}</h1><div style="padding:18px 20px;border-radius:10px;font-weight:600;margin-bottom:24px;background:${colorFor(snapshot.overall)}">Overall Status: ${escapeHtml(labelFor(snapshot.overall))}</div><ul style="list-style:none;padding:0;margin:0;display:grid;gap:12px">${rows}</ul><footer style="margin-top:24px;font-size:12px;color:#94a3b8">Independent status monitor · Updated ${escapeHtml(snapshot.generatedAt)} · <a href="/status.json" style="color:#93c5fd">JSON API</a></footer></main></body></html>`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    });
    res.end(html);
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "not_found" }));
});

server.listen(port, host, () => {
  console.log(`[status-page] listening on http://${host}:${port} (independent monitor)`);
});
