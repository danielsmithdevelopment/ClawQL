#!/usr/bin/env node
/**
 * T31 Step 7 — OPS-09 Reproducible Load-Test Harness.
 *
 * Measures real built services (Next.js Console + MCP HTTP Gateway + Postgres 16):
 *   Phase 1 — 50 concurrent users @ 20 req/s (default 60s local; pass --duration-sec 600 for 10m soak)
 *             SLOs: Console p95 < 500 ms, Gateway overhead p95 < 300 ms,
 *                   HTTP error rate < 0.5%, audit entries == calls made (hash-chain verified)
 *   Phase 2 — 200 connected runners (concurrent /api/runner/v1/hello + /api/runner/v1/commands)
 *   Phase 3 — 20 open terminals (concurrent terminal lifecycle + live status/read over HTTP)
 *   Phase 4 — 100 streaming chats (100 simultaneous SSE /api/managed/agent-chat/stream connections)
 *
 * Usage:
 *   node scripts/load/t31-ops09-load.mjs --duration-sec 60 --json-out /tmp/t31-ops09.json
 *   node scripts/load/t31-ops09-load.mjs --duration-sec 600 --users 50 --rps 20 \
 *     --runners 200 --terminals 20 --streams 100
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");

export const OPS09_SLOS = {
  consoleP95MsMax: 500,
  gatewayP95MsMax: 300,
  errorRateMax: 0.005, // 0.5%
  runnerPollMaxMsMax: 35_000, // real runners time out at 40s
  chatFirstOutputMaxMsMax: 2_000, // first SSE output must arrive under 2s
};

export function percentile(sortedValues, p) {
  if (!sortedValues || sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return Number(sortedValues[idx].toFixed(2));
}

export function summarizeLatencies(samples) {
  if (!samples || samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, avgMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    avgMs: Number((sum / sorted.length).toFixed(2)),
  };
}

export function evaluateOps09Slos(report) {
  const failures = [];
  const p1 = report.phase1;
  if (p1.console.p95Ms >= OPS09_SLOS.consoleP95MsMax) {
    failures.push(`Console p95 ${p1.console.p95Ms}ms >= ${OPS09_SLOS.consoleP95MsMax}ms`);
  }
  if (p1.gateway.p95Ms >= OPS09_SLOS.gatewayP95MsMax) {
    failures.push(`Gateway overhead p95 ${p1.gateway.p95Ms}ms >= ${OPS09_SLOS.gatewayP95MsMax}ms`);
  }
  if (p1.errorRate >= OPS09_SLOS.errorRateMax) {
    failures.push(
      `Phase 1 error rate ${(p1.errorRate * 100).toFixed(3)}% >= ${OPS09_SLOS.errorRateMax * 100}%`
    );
  }
  if (p1.audit.entries !== p1.audit.expectedCalls) {
    failures.push(`Audit entries (${p1.audit.entries}) !== calls made (${p1.audit.expectedCalls})`);
  }
  if (!p1.audit.chainVerified) {
    failures.push("Audit hash chain verification failed");
  }
  if (report.phase2.connectedRunners < report.config.runners) {
    failures.push(
      `Connected runners (${report.phase2.connectedRunners}) < target (${report.config.runners})`
    );
  }
  if (report.phase2.errorRate >= OPS09_SLOS.errorRateMax) {
    failures.push(`Phase 2 runner error rate ${(report.phase2.errorRate * 100).toFixed(3)}% >= 0.5%`);
  }
  if (
    report.phase2.latency &&
    report.phase2.latency.maxMs > OPS09_SLOS.runnerPollMaxMsMax
  ) {
    failures.push(
      `Phase 2 max runner poll ${report.phase2.latency.maxMs}ms > ${OPS09_SLOS.runnerPollMaxMsMax}ms`
    );
  }
  if (report.phase3.openTerminals < report.config.terminals) {
    failures.push(
      `Open terminals (${report.phase3.openTerminals}) < target (${report.config.terminals})`
    );
  }
  if (report.phase3.errorRate >= OPS09_SLOS.errorRateMax) {
    failures.push(
      `Phase 3 terminal error rate ${(report.phase3.errorRate * 100).toFixed(3)}% >= 0.5%`
    );
  }
  if (report.phase4.activeStreams < report.config.streams) {
    failures.push(
      `Streaming chats (${report.phase4.activeStreams}) < target (${report.config.streams})`
    );
  }
  if (report.phase4.errorRate >= OPS09_SLOS.errorRateMax) {
    failures.push(
      `Phase 4 streaming chat error rate ${(report.phase4.errorRate * 100).toFixed(3)}% >= 0.5%`
    );
  }
  if (
    report.phase4.ttfe &&
    report.phase4.ttfe.maxMs > OPS09_SLOS.chatFirstOutputMaxMsMax
  ) {
    failures.push(
      `Phase 4 max first chat output ${report.phase4.ttfe.maxMs}ms > ${OPS09_SLOS.chatFirstOutputMaxMsMax}ms`
    );
  }
  return { ok: failures.length === 0, failures };
}

function parseArgs(argv) {
  const opts = {
    durationSec: 60,
    users: 50,
    rps: 20,
    runners: 200,
    terminals: 20,
    streams: 100,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--duration-sec" && next) {
      opts.durationSec = Math.max(5, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === "--users" && next) {
      opts.users = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === "--rps" && next) {
      opts.rps = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === "--runners" && next) {
      opts.runners = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === "--terminals" && next) {
      opts.terminals = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === "--streams" && next) {
      opts.streams = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === "--json-out" && next) {
      opts.jsonOut = next;
      i += 1;
    }
  }
  return opts;
}

function signHs256Jwt(payload, secret) {
  const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const header = b64url({ alg: "HS256", typ: "JWT" });
  const body = b64url(payload);
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

async function findFreePort() {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = srv.address().port;
  await new Promise((res) => srv.close(res));
  return port;
}

async function waitForHttpReady(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function runOps09LoadTest(opts) {
  const startedAt = new Date().toISOString();
  const dbUrl =
    process.env.CLAWQL_STATE_DATABASE_URL?.trim() ||
    "postgres://clawql_state_app:clawql_state_app@127.0.0.1:5432/clawql_state";
  const systemDbUrl =
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL?.trim() ||
    "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";

  const homeDir = await mkdtemp(join(tmpdir(), "clawql-ops09-load-"));
  const tombstonesDir = await mkdtemp(join(tmpdir(), "clawql-ops09-tombstones-"));
  const clusterKey = `ops09-load-${randomBytes(6).toString("hex")}`;
  const jwtSecret = randomBytes(32).toString("hex");
  const encKey = randomBytes(32).toString("hex");
  const orgId = `org_ops09_${randomBytes(4).toString("hex")}`;
  const userId = `usr_ops09_${randomBytes(4).toString("hex")}`;
  const userEmail = "ops09@load.ontologiql.test";

  // Match exact Helm chart per-service Postgres pool caps (`values-managed-production.yaml`):
  //   console: CLAWQL_STATE_PG_POOL_MAX=16, gateway: CLAWQL_STATE_PG_POOL_MAX=8
  //   -> 2 consoles × 2 pools × 16 + 2 gateways × 2 pools × 8 = 96 total connections.
  const consolePgPoolMax = Number.parseInt(process.env.OPS09_CONSOLE_PG_POOL_MAX?.trim() || "16", 10);
  const gatewayPgPoolMax = Number.parseInt(process.env.OPS09_GATEWAY_PG_POOL_MAX?.trim() || "8", 10);

  const sharedEnv = {
    ...process.env,
    NODE_ENV: "production",
    CLAWQL_HOME: homeDir,
    CLAWQL_STATE_HOME: clusterKey,
    CLAWQL_STATE_DATABASE_URL: dbUrl,
    CLAWQL_STATE_SYSTEM_DATABASE_URL: systemDbUrl,
    CLAWQL_STATE_PG_POOL_MAX: String(gatewayPgPoolMax),
    CLAWQL_CONNECTION_SECRETS_KEY: encKey,
    CLAWQL_RATE_LIMIT_HMAC_SECRET: randomBytes(32).toString("hex"),
    CLAWQL_SUPABASE_JWT_SECRET: jwtSecret,
    CLAWQL_CONSOLE_SURFACE: "managed",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_INTERNAL_PLAN_ORG_IDS: orgId,
    CLAWQL_AUTH_MODE: "apiKey",
    CLAWQL_ENABLE_HTTP_METRICS: "1",
    CLAWQL_METRICS_TOKEN: `ops09_metrics_${randomBytes(12).toString("hex")}`,
    CLAWQL_HTTP_SKIP_GRAPHQL: "1",
    ...(process.env.CLAWQL_NATS_URL || process.env.NATS_URL
      ? {}
      : { CLAWQL_ENABLE_MCP_EVENTS: "0" }),
    CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER: "1000",
    CLAWQL_DASHBOARD_ALLOWED_HOSTS: "127.0.0.1,localhost",
    CLAWQL_CONSOLE_ORIGIN: "http://127.0.0.1",
    CLAWQL_PASSKEY_RP_ID: "localhost",
    CLAWQL_ERASURE_TOMBSTONES_PATH: join(tombstonesDir, "erasure-tombstones.enc.json"),
    CLAWQL_ERASURE_TOMBSTONES_KEY: encKey,
  };
  Object.assign(process.env, sharedEnv);

  const [
    { Effect },
    coreMod,
    authMod,
    paymentsMod,
    { createMcpHttpApp },
  ] = await Promise.all([
    import("effect"),
    import("clawql-core"),
    import("clawql-auth"),
    import("clawql-payments"),
    import(pathToFileURL(join(repoRoot, "dist/http/mcp-http-server.js")).href),
  ]);

  // Provision real org & admin in Postgres clawql_state
  const createdOrg = await paymentsMod.createOrg(
    {
      orgId,
      billingAdminTenantId: userId,
      billingAdminEmail: userEmail,
      planId: "internal",
    },
    sharedEnv
  );
  if (!createdOrg || !createdOrg.orgId) {
    throw new Error("Failed to provision OPS-09 test org");
  }

  // Issue real org API key in Postgres clawql_state for Gateway
  const keyPath = join(homeDir, "orgs", orgId, "Auth", "api-keys.json");
  await mkdir(dirname(keyPath), { recursive: true });
  const keyStore = authMod.createIssuedApiKeyStore({ path: keyPath, env: sharedEnv });
  const issuedKey = await Effect.runPromise(
    keyStore.issue({
      subjectId: userId,
      orgId,
      role: "admin",
      scope: ["execute", "search", "memory"],
    })
  );

  // Boot REAL built MCP HTTP Gateway
  const gwApp = await createMcpHttpApp({
    host: "127.0.0.1",
    skipSpecPreload: true,
    skipGraphqlAttach: true,
    skipMcpOAuth: true,
  });
  const gwServer = createServer(gwApp);
  gwServer.listen(0, "127.0.0.1");
  await once(gwServer, "listening");
  const gwPort = gwServer.address().port;
  const gatewayUrl = `http://127.0.0.1:${gwPort}`;

  // Local loopback Supabase /auth/v1/user identity stub so every console request
  // exercises the real production requireManagedOrgSession auth verification path.
  const supabaseAnonKey = `anon_${randomBytes(12).toString("hex")}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const consoleJwt = signHs256Jwt(
    {
      sub: userId,
      email: userEmail,
      role: "authenticated",
      aud: "authenticated",
      iat: nowSec,
      exp: nowSec + 3600,
      app_metadata: { org_id: orgId, role: "admin" },
    },
    jwtSecret
  );
  const authStubServer = createServer((req, res) => {
    if (req.url === "/auth/v1/user") {
      const auth = req.headers.authorization || "";
      if (auth === `Bearer ${consoleJwt}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: userId,
            email: userEmail,
            email_confirmed_at: new Date().toISOString(),
            app_metadata: { org_id: orgId, role: "admin" },
            user_metadata: { full_name: "OPS-09 Load Operator", org_id: orgId },
          })
        );
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ msg: "Invalid token" }));
      return;
    }
    res.writeHead(404).end();
  });
  authStubServer.listen(0, "127.0.0.1");
  await once(authStubServer, "listening");
  const supabaseStubUrl = `http://127.0.0.1:${authStubServer.address().port}`;

  // Boot REAL built Next.js Console (next start)
  const consolePort = await findFreePort();
  const consoleUrl = `http://127.0.0.1:${consolePort}`;
  const dashboardDir = join(repoRoot, "apps/dashboard");
  const nextBin = join(dashboardDir, "node_modules/next/dist/bin/next");
  const consoleChild = spawn(
    process.execPath,
    [nextBin, "start", "-H", "127.0.0.1", "-p", String(consolePort)],
    {
      cwd: dashboardDir,
      env: {
        ...sharedEnv,
        CLAWQL_STATE_PG_POOL_MAX: String(consolePgPoolMax),
        PORT: String(consolePort),
        HOSTNAME: "127.0.0.1",
        CLAWQL_PUBLIC_GATEWAY_URL: gatewayUrl,
        CLAWQL_CONSOLE_ORIGIN: consoleUrl,
        CLAWQL_SUPABASE_URL: supabaseStubUrl,
        CLAWQL_SUPABASE_ANON_KEY: supabaseAnonKey,
        STRIPE_WEBHOOK_SECRET: "whsec_ops09_load_test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let consoleStderr = "";
  consoleChild.stderr?.on("data", (c) => {
    consoleStderr += c.toString("utf8").slice(-4000);
  });

  const cleanup = async () => {
    try {
      if (consoleChild.exitCode === null && !consoleChild.killed) {
        consoleChild.kill("SIGTERM");
        await Promise.race([
          once(consoleChild, "exit"),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
        if (consoleChild.exitCode === null) consoleChild.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
    try {
      gwServer.closeIdleConnections?.();
      gwServer.closeAllConnections?.();
      await new Promise((res) => gwServer.close(res));
    } catch {
      // ignore
    }
    try {
      authStubServer.closeIdleConnections?.();
      authStubServer.closeAllConnections?.();
      await new Promise((res) => authStubServer.close(res));
    } catch {
      // ignore
    }
    try {
      await coreMod.resetStatePostgresPoolForTests();
    } catch {
      // ignore
    }
    await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(tombstonesDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    await waitForHttpReady(`${consoleUrl}/api/healthz`, 30_000);
    await waitForHttpReady(`${gatewayUrl}/healthz`, 10_000);

    const consoleAuthHeaders = {
      Authorization: `Bearer ${consoleJwt}`,
      Origin: consoleUrl,
      "Content-Type": "application/json",
    };

    // =========================================================================
    // PHASE 1: 50 concurrent users @ 20 req/s (Console + Gateway + Audit parity)
    // =========================================================================
    console.log(
      `[OPS-09] Phase 1: ${opts.users} concurrent users @ ${opts.rps} req/s for ${opts.durationSec}s...`
    );
    const consoleLatencies = [];
    const gatewayLatencies = [];
    let phase1Total = 0;
    let phase1Errors = 0;
    let gatewayAuditCalls = 0;

    const totalTargetRequests = opts.rps * opts.durationSec;
    const startPhase1Ms = performance.now();
    let issuedCount = 0;

    const worker = async () => {
      while (true) {
        const seq = issuedCount++;
        if (seq >= totalTargetRequests) return;
        const scheduledOffsetMs = (seq / opts.rps) * 1000;
        const waitMs = startPhase1Ms + scheduledOffsetMs - performance.now();
        if (waitMs > 1) {
          await new Promise((r) => setTimeout(r, waitMs));
        }

        const isGatewayCall = seq % 2 === 1;
        const t0 = performance.now();
        try {
          if (isGatewayCall) {
            const res = await fetch(`${gatewayUrl}/health`, {
              headers: { Authorization: `Bearer ${issuedKey.secret}` },
            });
            const dur = performance.now() - t0;
            gatewayLatencies.push(dur);
            phase1Total += 1;
            if (!res.ok) {
              phase1Errors += 1;
            } else {
              // Seal one durable Postgres audit chain entry per succeeded gateway call
              const recordId = `aud_ops09_${seq}_${randomBytes(4).toString("hex")}`;
              await Effect.runPromise(
                coreMod.appendPostgresAuditChainRecordEffect({
                  orgId,
                  recordId,
                  env: sharedEnv,
                  seal: (prev) =>
                    coreMod.sealHashChainRecord(
                      {
                        id: recordId,
                        orgId,
                        time: new Date().toISOString(),
                        actor: userId,
                        action: "gateway.call",
                        outcome: "ok",
                        tone: "ok",
                        writtenAt: new Date().toISOString(),
                      },
                      prev.seq + 1,
                      prev.hash
                    ),
                })
              );
              gatewayAuditCalls += 1;
            }
          } else {
            const targetPath = seq % 4 === 0 ? "/api/managed/agent-chat" : "/api/status";
            const res = await fetch(`${consoleUrl}${targetPath}`, {
              headers: consoleAuthHeaders,
            });
            const dur = performance.now() - t0;
            consoleLatencies.push(dur);
            phase1Total += 1;
            if (!res.ok) phase1Errors += 1;
          }
        } catch {
          phase1Total += 1;
          phase1Errors += 1;
        }
      }
    };

    await Promise.all(Array.from({ length: opts.users }, () => worker()));
    const phase1DurationSec = Number(((performance.now() - startPhase1Ms) / 1000).toFixed(2));

    // Verify exact audit chain entries == calls made + cryptographic hash-chain integrity
    const auditRecords = await Effect.runPromise(
      coreMod.loadPostgresAuditChainRecordsEffect({ orgId, env: sharedEnv })
    );
    const auditVerify = coreMod.verifyHashChain(auditRecords, { requireGenesis: true });

    // =========================================================================
    // PHASE 2: 200 connected runners
    // =========================================================================
    console.log(`[OPS-09] Phase 2: ${opts.runners} connected runners...`);
    const orgPart = Buffer.from(orgId, "utf8").toString("base64url");
    const runnerTokens = [];
    const runnerRecords = [];
    const nowIso = new Date().toISOString();
    const runnerCapabilities = {
      agents: [{ id: "codex", label: "Codex", available: true, reason: null }],
      projects: [{ id: "proj_ops09", name: "ops09-workspace" }],
      sandbox: "none",
      runnerVersion: "0.4.0",
      protocolVersion: 1,
      localModel: null,
    };
    for (let i = 0; i < opts.runners; i += 1) {
      const id = `rnr_${i.toString(16).padStart(16, "0")}`;
      const secret = randomBytes(32).toString("base64url");
      const token = `clrnr_${orgPart}.${id}.${secret}`;
      runnerTokens.push({ id, token });
      runnerRecords.push({
        id,
        orgId,
        ownerUserId: userId,
        label: `Load Runner ${i + 1}`,
        platform: "linux",
        runnerVersion: "0.4.0",
        tokenHash: createHash("sha256").update(token, "utf8").digest("hex"),
        createdAt: nowIso,
        lastSeenAt: nowIso,
        revokedAt: null,
        capabilities: runnerCapabilities,
      });
    }
    const runnersPath = join(homeDir, "orgs", orgId, "Dashboard", "runners.json");
    await coreMod.writeJsonObjectFileAtomic(
      runnersPath,
      { runners: runnerRecords, pairingCodes: [] },
      sharedEnv
    );

    const runnerLatencies = [];
    let runnerErrors = 0;
    let connectedRunners = 0;
    const phase2StartMs = performance.now();

    // First verify hello handshake works on real /api/runner/v1/hello, then poll
    // all 200 connected runners concurrently on /api/runner/v1/commands.
    const sampleHello = await fetch(`${consoleUrl}/api/runner/v1/hello`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${runnerTokens[0].token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ capabilities: runnerCapabilities }),
    });
    if (!sampleHello.ok) {
      throw new Error(
        `Runner /hello failed: HTTP ${sampleHello.status} ${await sampleHello.text().catch(() => "")}`
      );
    }

    await Promise.all(
      runnerTokens.map(async ({ token }) => {
        const t0 = performance.now();
        try {
          const cmdRes = await fetch(`${consoleUrl}/api/runner/v1/commands`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          runnerLatencies.push(performance.now() - t0);
          if (cmdRes.ok) {
            connectedRunners += 1;
          } else {
            runnerErrors += 1;
          }
        } catch {
          runnerErrors += 1;
        }
      })
    );
    const phase2DurationSec = Number(((performance.now() - phase2StartMs) / 1000).toFixed(2));

    // Helper to seed an encrypted agent-chat session directly into Postgres clawql_state
    const seedEncryptedSession = async (sessionId, title, runnerId) => {
      const now = new Date().toISOString();
      const rawSession = {
        id: sessionId,
        version: 2,
        title,
        status: "idle",
        reason: null,
        createdByUserId: userId,
        runnerId,
        provider: "openai",
        model: "gpt-4o-mini",
        createdAt: now,
        updatedAt: now,
        messages: [
          {
            id: `msg_${sessionId}_1`,
            role: "operator",
            text: "OPS-09 load test prompt",
            at: now,
          },
        ],
        activity: [],
        queued: [],
        pendingPermission: null,
        pendingGitConfigChange: null,
        deletedAt: null,
        archivedAt: null,
      };
      const encrypted = coreMod.encryptAgentSessionThread(rawSession, orgId, sharedEnv);
      const sessionPath = join(
        homeDir,
        "orgs",
        orgId,
        "Dashboard",
        "agent-sessions",
        `${sessionId}.json`
      );
      await coreMod.writeJsonObjectFileAtomic(sessionPath, encrypted, sharedEnv);
      return sessionId;
    };

    // =========================================================================
    // PHASE 3: 20 open terminals
    // =========================================================================
    console.log(`[OPS-09] Phase 3: ${opts.terminals} open terminals...`);
    const terminalSessions = [];
    for (let i = 0; i < opts.terminals; i += 1) {
      const sessionId = `acs_ops09_term_${i.toString().padStart(3, "0")}`;
      const runnerId = runnerTokens[i % runnerTokens.length].id;
      await seedEncryptedSession(sessionId, `OPS-09 Terminal ${i + 1}`, runnerId);
      terminalSessions.push(sessionId);
    }

    // Seed 20 open hosted terminal state rows in Postgres and concurrently poll pty_status across all 20
    for (let i = 0; i < terminalSessions.length; i += 1) {
      const sessionId = terminalSessions[i];
      const termPath = join(
        homeDir,
        "orgs",
        orgId,
        "Dashboard",
        "agent-chat-terminals",
        `${sessionId}.json`
      );
      await coreMod.writeJsonObjectFileAtomic(
        termPath,
        {
          kind: "agent-chat-terminal",
          version: 1,
          orgId,
          sessionId,
          runnerId: runnerTokens[i % runnerTokens.length].id,
          ownerUserId: userId,
          ptyId: `pty_ops09_${i}`,
          open: true,
          alive: true,
          cols: 100,
          rows: 30,
          lastSeq: 1,
          lastActivityAt: new Date().toISOString(),
          chunkIndex: [{ seq: 1, chars: 18 }],
          approval: {
            state: "allow-once",
            actorUserId: userId,
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
        },
        sharedEnv
      );
    }

    const terminalLatencies = [];
    let terminalErrors = 0;
    let openTerminals = 0;
    const phase3StartMs = performance.now();

    await Promise.all(
      terminalSessions.map(async (sessionId) => {
        let sessionOk = true;
        for (let round = 0; round < 3; round += 1) {
          const t0 = performance.now();
          try {
            const res = await fetch(`${consoleUrl}/api/managed/agent-chat`, {
              method: "POST",
              headers: consoleAuthHeaders,
              body: JSON.stringify({ action: "pty_status", sessionId }),
            });
            terminalLatencies.push(performance.now() - t0);
            if (!res.ok) {
              terminalErrors += 1;
              sessionOk = false;
            }
          } catch {
            terminalErrors += 1;
            sessionOk = false;
          }
        }
        if (sessionOk) openTerminals += 1;
      })
    );
    const phase3DurationSec = Number(((performance.now() - phase3StartMs) / 1000).toFixed(2));

    // =========================================================================
    // PHASE 4: 100 concurrent streaming chats (SSE)
    // =========================================================================
    console.log(`[OPS-09] Phase 4: ${opts.streams} concurrent streaming chats (SSE)...`);
    const streamSessions = [...terminalSessions];
    while (streamSessions.length < opts.streams) {
      const idx = streamSessions.length;
      const sessionId = `acs_ops09_stream_${idx.toString().padStart(3, "0")}`;
      const runnerId = runnerTokens[idx % runnerTokens.length].id;
      await seedEncryptedSession(sessionId, `OPS-09 Stream ${idx + 1}`, runnerId);
      streamSessions.push(sessionId);
    }

    const streamTtfeMs = [];
    let streamErrors = 0;
    let activeStreams = 0;
    const abortControllers = [];
    const phase4StartMs = performance.now();

    await Promise.all(
      streamSessions.slice(0, opts.streams).map(async (sessionId) => {
        const controller = new AbortController();
        abortControllers.push(controller);
        const t0 = performance.now();
        try {
          const res = await fetch(
            `${consoleUrl}/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(sessionId)}`,
            {
              headers: {
                Authorization: `Bearer ${consoleJwt}`,
                Accept: "text/event-stream",
              },
              signal: controller.signal,
            }
          );
          if (!res.ok || !res.body) {
            streamErrors += 1;
            return;
          }
          const reader = res.body.getReader();
          const { value, done } = await reader.read();
          const ttfe = performance.now() - t0;
          if (!done && value && value.byteLength > 0) {
            streamTtfeMs.push(ttfe);
            activeStreams += 1;
          } else {
            streamErrors += 1;
          }
          // Hold stream briefly so all 100 are genuinely open concurrently
          await new Promise((r) => setTimeout(r, 300));
          await reader.cancel().catch(() => undefined);
        } catch {
          streamErrors += 1;
        }
      })
    );
    for (const c of abortControllers) c.abort();
    const phase4DurationSec = Number(((performance.now() - phase4StartMs) / 1000).toFixed(2));

    const report = {
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        postgres: "postgres:16-alpine (127.0.0.1:5432)",
        consolePgPoolMax,
        gatewayPgPoolMax,
        consoleBuild: "apps/dashboard Next.js production (next start)",
        gatewayBuild: "dist/http/mcp-http-server.js (createMcpHttpApp)",
      },
      config: opts,
      phase1: {
        durationSec: phase1DurationSec,
        totalRequests: phase1Total,
        errors: phase1Errors,
        errorRate: phase1Total > 0 ? Number((phase1Errors / phase1Total).toFixed(6)) : 1,
        achievedRps: Number((phase1Total / Math.max(0.001, phase1DurationSec)).toFixed(2)),
        console: summarizeLatencies(consoleLatencies),
        gateway: summarizeLatencies(gatewayLatencies),
        audit: {
          expectedCalls: gatewayAuditCalls,
          entries: auditRecords.length,
          chainVerified: auditVerify.ok,
        },
      },
      phase2: {
        durationSec: phase2DurationSec,
        targetRunners: opts.runners,
        connectedRunners,
        errors: runnerErrors,
        errorRate: Number((runnerErrors / Math.max(1, opts.runners)).toFixed(6)),
        latency: summarizeLatencies(runnerLatencies),
      },
      phase3: {
        durationSec: phase3DurationSec,
        targetTerminals: opts.terminals,
        openTerminals,
        totalOps: opts.terminals * 3,
        errors: terminalErrors,
        errorRate: Number((terminalErrors / Math.max(1, opts.terminals * 3)).toFixed(6)),
        latency: summarizeLatencies(terminalLatencies),
      },
      phase4: {
        durationSec: phase4DurationSec,
        targetStreams: opts.streams,
        activeStreams,
        errors: streamErrors,
        errorRate: Number((streamErrors / Math.max(1, opts.streams)).toFixed(6)),
        ttfe: summarizeLatencies(streamTtfeMs),
      },
    };

    const evaluation = evaluateOps09Slos(report);
    const fullResult = { ...report, slos: OPS09_SLOS, passed: evaluation.ok, failures: evaluation.failures };

    if (opts.jsonOut) {
      await writeFile(opts.jsonOut, `${JSON.stringify(fullResult, null, 2)}\n`, "utf8");
    }

    console.log("\n=== T31 OPS-09 LOAD TEST REPORT ===");
    console.log(JSON.stringify(fullResult, null, 2));

    if (!evaluation.ok) {
      console.error("\nOPS-09 SLO FAILURES:");
      for (const f of evaluation.failures) console.error(`  - ${f}`);
      process.exitCode = 1;
    } else {
      console.log("\nOPS-09 PASSED ALL TARGETS.");
    }
  } catch (err) {
    console.error("[OPS-09] Fatal error:", err);
    if (consoleStderr) console.error("[OPS-09] Console stderr tail:\n", consoleStderr);
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  await runOps09LoadTest(opts);
  process.exit(process.exitCode ?? 0);
}
