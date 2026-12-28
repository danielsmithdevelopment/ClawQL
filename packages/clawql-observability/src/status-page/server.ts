/**
 * T31 Step 4 — Independent Status Page Monitor & HTTP Server.
 *
 * Runs completely separately from the product console, gateway, database,
 * NATS, and Vault so customers and operators can always reach the status page
 * even during a full product outage.
 *
 * Covers all 5 required subsystems:
 *   1. console
 *   2. chat
 *   3. gateway
 *   4. runner_connections
 *   5. billing
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Effect } from "effect";

export type StatusComponentId = "console" | "chat" | "gateway" | "runner_connections" | "billing";

export type ComponentHealthState = "operational" | "degraded" | "outage";
export type OverallStatusState = "operational" | "degraded" | "major_outage";

export type StatusProbeConfig = {
  readonly id: StatusComponentId;
  readonly name: string;
  readonly url: string;
  /** Optional JSON boolean field to check on 200 JSON responses (e.g. `chat`, `billingWebhooks`). */
  readonly jsonBooleanField?: string;
  readonly timeoutMs?: number;
};

export type ComponentStatusResult = {
  readonly id: StatusComponentId;
  readonly name: string;
  readonly status: ComponentHealthState;
  readonly httpStatus: number | null;
  readonly latencyMs: number;
  readonly checkedAt: string;
  readonly reason: string;
};

export type StatusPageSnapshot = {
  readonly overall: OverallStatusState;
  readonly generatedAt: string;
  readonly components: readonly ComponentStatusResult[];
};

export type StatusPageConfig = {
  readonly consoleBaseUrl: string;
  readonly gatewayBaseUrl: string;
  readonly chatProbeUrl?: string;
  readonly runnerProbeUrl?: string;
  readonly billingProbeUrl?: string;
  readonly timeoutMs?: number;
  readonly title?: string;
};

export function buildDefaultStatusProbes(config: StatusPageConfig): readonly StatusProbeConfig[] {
  const consoleBase = config.consoleBaseUrl.replace(/\/$/, "");
  const gatewayBase = config.gatewayBaseUrl.replace(/\/$/, "");
  const timeoutMs = config.timeoutMs ?? 3000;
  return [
    {
      id: "console",
      name: "Console",
      url: `${consoleBase}/api/k8s/health`,
      timeoutMs,
    },
    {
      id: "chat",
      name: "Chat",
      url: config.chatProbeUrl?.trim() || `${consoleBase}/api/status`,
      jsonBooleanField: config.chatProbeUrl?.trim() ? undefined : "chat",
      timeoutMs,
    },
    {
      id: "gateway",
      name: "Gateway",
      url: `${gatewayBase}/healthz`,
      timeoutMs,
    },
    {
      id: "runner_connections",
      name: "Runner Connections",
      url: config.runnerProbeUrl?.trim() || `${consoleBase}/api/status`,
      jsonBooleanField: config.runnerProbeUrl?.trim() ? undefined : "runnerConnections",
      timeoutMs,
    },
    {
      id: "billing",
      name: "Billing",
      url: config.billingProbeUrl?.trim() || `${consoleBase}/api/status`,
      jsonBooleanField: config.billingProbeUrl?.trim() ? undefined : "billingWebhooks",
      timeoutMs,
    },
  ];
}

export function probeStatusComponentEffect(
  probe: StatusProbeConfig,
  fetchImpl: typeof fetch = fetch
): Effect.Effect<ComponentStatusResult> {
  return Effect.tryPromise({
    try: async (): Promise<ComponentStatusResult> => {
      const started = performance.now();
      const checkedAt = new Date().toISOString();
      const controller = new AbortController();
      const timeoutMs = probe.timeoutMs ?? 3000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(probe.url, {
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
          const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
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
      } catch (err: unknown) {
        const latencyMs = Math.round(performance.now() - started);
        const isAbort = err instanceof Error && err.name === "AbortError";
        return {
          id: probe.id,
          name: probe.name,
          status: "outage",
          httpStatus: null,
          latencyMs,
          checkedAt,
          reason: isAbort ? "timeout" : "unreachable",
        };
      } finally {
        clearTimeout(timer);
      }
    },
    catch: () => new Error("probe_failed"),
  }).pipe(
    Effect.orElseSucceed((): ComponentStatusResult => ({
      id: probe.id,
      name: probe.name,
      status: "outage",
      httpStatus: null,
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      reason: "probe_error",
    }))
  );
}

export function computeOverallStatus(
  components: readonly ComponentStatusResult[]
): OverallStatusState {
  if (components.length === 0) return "major_outage";
  const outages = components.filter((c) => c.status === "outage").length;
  const degraded = components.filter((c) => c.status === "degraded").length;
  if (outages === components.length || outages >= 3) return "major_outage";
  if (outages > 0 || degraded > 0) return "degraded";
  return "operational";
}

export function collectStatusPageSnapshotEffect(input: {
  readonly probes: readonly StatusProbeConfig[];
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<StatusPageSnapshot> {
  const fetchImpl = input.fetchImpl ?? fetch;
  return Effect.forEach(input.probes, (probe) => probeStatusComponentEffect(probe, fetchImpl), {
    concurrency: 5,
  }).pipe(
    Effect.map((components) => ({
      overall: computeOverallStatus(components),
      generatedAt: new Date().toISOString(),
      components,
    }))
  );
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function badgeLabel(status: ComponentHealthState | OverallStatusState): string {
  if (status === "operational") return "Operational";
  if (status === "degraded") return "Degraded Performance";
  if (status === "major_outage") return "Major Outage";
  return "Outage";
}

function badgeColor(status: ComponentHealthState | OverallStatusState): string {
  if (status === "operational") return "#15803d";
  if (status === "degraded") return "#b45309";
  return "#b91c1c";
}

/**
 * Self-contained HTML status page with zero external CDN/product dependencies.
 */
export function renderStatusPageHtml(
  snapshot: StatusPageSnapshot,
  title = "Ontologiql System Status"
): string {
  const rows = snapshot.components
    .map(
      (c) => `
      <li class="row" data-component="${escapeHtml(c.id)}" data-status="${escapeHtml(c.status)}">
        <div>
          <strong>${escapeHtml(c.name)}</strong>
          <div class="meta">Latency: ${c.latencyMs} ms &middot; Checked: ${escapeHtml(c.checkedAt)}</div>
        </div>
        <span class="badge" style="background:${badgeColor(c.status)}">${escapeHtml(badgeLabel(c.status))}</span>
      </li>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #0f172a; color: #f8fafc; }
    main { max-width: 720px; margin: 40px auto; padding: 24px; }
    .banner { padding: 18px 20px; border-radius: 10px; font-weight: 600; margin-bottom: 24px; }
    ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
    .row { display: flex; justify-content: space-between; align-items: center; padding: 14px 18px; background: #1e293b; border-radius: 10px; }
    .meta { font-size: 12px; color: #94a3b8; margin-top: 4px; }
    .badge { padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: #fff; }
    footer { margin-top: 24px; font-size: 12px; color: #94a3b8; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <div class="banner" style="background:${badgeColor(snapshot.overall)}">
      Overall Status: ${escapeHtml(badgeLabel(snapshot.overall))}
    </div>
    <ul>
${rows}
    </ul>
    <footer>Independent status monitor &middot; Updated ${escapeHtml(snapshot.generatedAt)} &middot; <a href="/status.json" style="color:#93c5fd">JSON API</a></footer>
  </main>
</body>
</html>`;
}

export function createIndependentStatusPageServer(input: {
  readonly probes: readonly StatusProbeConfig[];
  readonly title?: string;
  readonly fetchImpl?: typeof fetch;
}): Server {
  const title = input.title ?? "Ontologiql System Status";
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/healthz") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true, independent: true, time: new Date().toISOString() }));
      return;
    }

    if (path === "/status.json" || path === "/") {
      void Effect.runPromise(
        collectStatusPageSnapshotEffect({ probes: input.probes, fetchImpl: input.fetchImpl })
      )
        .then((snapshot) => {
          if (path === "/status.json") {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            });
            res.end(JSON.stringify(snapshot));
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
          });
          res.end(renderStatusPageHtml(snapshot, title));
        })
        .catch(() => {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "status_probe_failed" }));
        });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
}
