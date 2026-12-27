import { access, constants as fsConstants } from "node:fs/promises";
import { connect as netConnect } from "node:net";

import { resolveStateHome, stateDatabaseUrl } from "clawql-core";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function probeStateStore(env: NodeJS.ProcessEnv): Promise<boolean> {
  const pgUrl = stateDatabaseUrl(env);
  if (pgUrl) {
    try {
      const parsed = new URL(pgUrl);
      if (!parsed.hostname) return false;
      const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
      if (!Number.isFinite(port) || port <= 0 || port > 65535) return false;
      return await tcpProbe(parsed.hostname, port, 1500);
    } catch {
      return false;
    }
  }
  try {
    const home = resolveStateHome(env);
    await access(home, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function probeVaultIfConfigured(env: NodeJS.ProcessEnv): Promise<boolean> {
  const vaultAddr = env.VAULT_ADDR?.trim() || env.CLAWQL_VAULT_ADDR?.trim() || "";
  if (!vaultAddr) return true;
  try {
    const res = await fetch(`${vaultAddr.replace(/\/$/, "")}/v1/sys/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(1500),
    });
    return res.status === 200 || res.status === 429;
  } catch {
    return false;
  }
}

async function probeGateway(env: NodeJS.ProcessEnv): Promise<boolean> {
  const gateway =
    env.CLAWQL_PUBLIC_GATEWAY_URL?.trim() ||
    env.NEXT_PUBLIC_CLAWQL_GATEWAY_URL?.trim() ||
    env.CLAWQL_MANAGED_GATEWAY_URL?.trim() ||
    env.CLAWQL_CONSOLE_ORIGIN?.trim() ||
    "http://127.0.0.1:18080";
  try {
    const res = await fetch(`${gateway.replace(/\/$/, "")}/healthz`, {
      cache: "no-store",
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * GW-13 / T31 Step 4 live status aggregation: console liveness plus real probes for
 * gateway `/healthz`, chat subsystem (state store + Vault when configured),
 * runner connections (state store backing runner tokens & command queues), and
 * billing webhook readiness. Contains zero secrets or customer content.
 */
export async function GET() {
  const env = process.env;
  const [gatewayOk, stateStoreOk, vaultOk] = await Promise.all([
    probeGateway(env),
    probeStateStore(env),
    probeVaultIfConfigured(env),
  ]);
  const stripeWebhook = Boolean(
    env.STRIPE_WEBHOOK_SECRET?.trim() || env.CLAWQL_STRIPE_WEBHOOK_SECRET?.trim()
  );
  // Chat requires durable session/state storage and unsealed Vault (when configured)
  // to resolve customer model keys. Runner connections require the shared state store
  // for runner token auth, command queues, and event cursors.
  const chatOk = stateStoreOk && vaultOk;
  const runnerConnectionsOk = stateStoreOk;
  return NextResponse.json({
    ok: gatewayOk && chatOk && runnerConnectionsOk,
    console: true,
    chat: chatOk,
    gateway: gatewayOk,
    runnerConnections: runnerConnectionsOk,
    billingWebhooks: stripeWebhook,
    time: new Date().toISOString(),
  });
}
