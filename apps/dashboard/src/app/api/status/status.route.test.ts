import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as getStatus } from "./route";

async function startStub(
  handler: Parameters<typeof createServer>[0]
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((res) => {
        server.closeAllConnections?.();
        server.close(() => res());
      }),
  };
}

describe("T31 Fix 3 — GET /api/status real subsystem probes", () => {
  const saved = new Map<string, string | undefined>();
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_PUBLIC_GATEWAY_URL",
    "CLAWQL_STATE_DATABASE_URL",
    "VAULT_ADDR",
    "CLAWQL_VAULT_ADDR",
    "STRIPE_WEBHOOK_SECRET",
  ] as const;
  const closers: Array<() => Promise<void>> = [];
  let homeDir = "";

  beforeEach(async () => {
    for (const k of envKeys) saved.set(k, process.env[k]);
    homeDir = await mkdtemp(join(tmpdir(), "clawql-status-route-"));
    process.env.CLAWQL_HOME = homeDir;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    delete process.env.VAULT_ADDR;
    delete process.env.CLAWQL_VAULT_ADDR;
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_status_test";
  });

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
    for (const k of envKeys) {
      const prev = saved.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    saved.clear();
    if (homeDir) await rm(homeDir, { recursive: true, force: true });
  });

  it("reports chat, runnerConnections, and gateway healthy when live probes pass", async () => {
    const gw = await startStub((req, res) => {
      res.writeHead(req.url === "/healthz" ? 200 : 404).end('{"status":"ok"}');
    });
    const vault = await startStub((req, res) => {
      res.writeHead(req.url === "/v1/sys/health" ? 200 : 404).end('{"sealed":false}');
    });
    closers.push(gw.close, vault.close);
    process.env.CLAWQL_PUBLIC_GATEWAY_URL = gw.url;
    process.env.VAULT_ADDR = vault.url;

    const res = await getStatus();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      console: true,
      chat: true,
      gateway: true,
      runnerConnections: true,
      billingWebhooks: true,
    });
  });

  it("flips chat and runnerConnections to false when Postgres state store is unreachable", async () => {
    const gw = await startStub((_req, res) => {
      res.writeHead(200).end('{"status":"ok"}');
    });
    // Bind and close a port so TCP connect fails deterministically
    const deadDb = await startStub((_req, res) => res.end());
    const deadPort = new URL(deadDb.url).port;
    await deadDb.close();

    closers.push(gw.close);
    process.env.CLAWQL_PUBLIC_GATEWAY_URL = gw.url;
    process.env.CLAWQL_STATE_DATABASE_URL = `postgres://u:p@127.0.0.1:${deadPort}/clawql_state`;

    const res = await getStatus();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.chat).toBe(false);
    expect(body.runnerConnections).toBe(false);
    expect(body.gateway).toBe(true);
  });

  it("flips chat to false when Vault is sealed (HTTP 503) while runnerConnections stays true", async () => {
    const gw = await startStub((_req, res) => {
      res.writeHead(200).end('{"status":"ok"}');
    });
    const sealedVault = await startStub((_req, res) => {
      res.writeHead(503).end('{"sealed":true}');
    });
    closers.push(gw.close, sealedVault.close);
    process.env.CLAWQL_PUBLIC_GATEWAY_URL = gw.url;
    process.env.VAULT_ADDR = sealedVault.url;

    const res = await getStatus();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.chat).toBe(false);
    expect(body.runnerConnections).toBe(true);
    expect(body.gateway).toBe(true);
  });
});
