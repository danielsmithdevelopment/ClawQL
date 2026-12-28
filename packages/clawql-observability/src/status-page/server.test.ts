import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildDefaultStatusProbes,
  createIndependentStatusPageServer,
  type StatusPageSnapshot,
} from "./server.js";

function listenServer(server: Server): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

describe("T31 Step 4 — Independent Status Page", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it("reports all 5 subsystems (console, chat, gateway, runner_connections, billing) operational when product is healthy", async () => {
    const product = await listenServer(
      createServer((req, res) => {
        if (req.url === "/api/k8s/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/api/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              console: true,
              chat: true,
              gateway: true,
              runnerConnections: true,
              billingWebhooks: true,
            })
          );
          return;
        }
        if (req.url === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.writeHead(404).end();
      })
    );
    closers.push(product.close);

    const probes = buildDefaultStatusProbes({
      consoleBaseUrl: product.url,
      gatewayBaseUrl: product.url,
      timeoutMs: 1000,
    });
    const statusPage = await listenServer(createIndependentStatusPageServer({ probes }));
    closers.push(statusPage.close);

    const jsonRes = await fetch(`${statusPage.url}/status.json`);
    expect(jsonRes.status).toBe(200);
    const snapshot = (await jsonRes.json()) as StatusPageSnapshot;
    expect(snapshot.overall).toBe("operational");
    expect(snapshot.components.map((c) => c.id)).toEqual([
      "console",
      "chat",
      "gateway",
      "runner_connections",
      "billing",
    ]);
    for (const component of snapshot.components) {
      expect(component.status).toBe("operational");
    }

    const htmlRes = await fetch(`${statusPage.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Overall Status: Operational");
    expect(html).toContain("Console");
    expect(html).toContain("Chat");
    expect(html).toContain("Gateway");
    expect(html).toContain("Runner Connections");
    expect(html).toContain("Billing");
  });

  it("stays UP (HTTP 200) and reports degraded when a single subsystem (billing) fails", async () => {
    const product = await listenServer(
      createServer((req, res) => {
        if (req.url === "/api/k8s/health" || req.url === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/api/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              console: true,
              chat: true,
              gateway: true,
              runnerConnections: true,
              billingWebhooks: false,
            })
          );
          return;
        }
        res.writeHead(404).end();
      })
    );
    closers.push(product.close);

    const probes = buildDefaultStatusProbes({
      consoleBaseUrl: product.url,
      gatewayBaseUrl: product.url,
      timeoutMs: 1000,
    });
    const statusPage = await listenServer(createIndependentStatusPageServer({ probes }));
    closers.push(statusPage.close);

    const res = await fetch(`${statusPage.url}/status.json`);
    expect(res.status).toBe(200);
    const snapshot = (await res.json()) as StatusPageSnapshot;
    expect(snapshot.overall).toBe("degraded");
    expect(snapshot.components.find((c) => c.id === "billing")?.status).toBe("outage");
    expect(snapshot.components.find((c) => c.id === "console")?.status).toBe("operational");
  });

  it("stays UP and serves HTML + JSON reporting major_outage when the entire product is down", async () => {
    // Bind and immediately close a port so connections are guaranteed refused.
    const dead = await listenServer(createServer((_req, res) => res.end()));
    const deadUrl = dead.url;
    await dead.close();

    const probes = buildDefaultStatusProbes({
      consoleBaseUrl: deadUrl,
      gatewayBaseUrl: deadUrl,
      timeoutMs: 500,
    });
    const statusPage = await listenServer(createIndependentStatusPageServer({ probes }));
    closers.push(statusPage.close);

    // Independent status page liveness stays 200
    const healthRes = await fetch(`${statusPage.url}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, independent: true });

    // Status API stays 200 and reports major_outage across all 5 components
    const jsonRes = await fetch(`${statusPage.url}/status.json`);
    expect(jsonRes.status).toBe(200);
    const snapshot = (await jsonRes.json()) as StatusPageSnapshot;
    expect(snapshot.overall).toBe("major_outage");
    expect(snapshot.components).toHaveLength(5);
    for (const component of snapshot.components) {
      expect(component.status).toBe("outage");
    }

    // HTML page renders cleanly with zero product dependencies
    const htmlRes = await fetch(`${statusPage.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Overall Status: Major Outage");
  });
});
