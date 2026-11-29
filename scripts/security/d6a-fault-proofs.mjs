#!/usr/bin/env node
/**
 * D6a fault-removal proofs (spec proofs 1, 2, 3, and 9 / G0 TLS).
 * Spec proof 8 is desktop DT3 (D6b) — not run here.
 *
 * Each proof temporarily breaks one gate, asserts the named row goes red /
 * admits, then restores. No LocalStack required (in-process gRPC + memory WORM).
 *
 * Usage: node scripts/security/d6a-fault-proofs.mjs
 * Writes: /opt/cursor/artifacts/d6a-fault-proofs.md
 */
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as grpc from "@grpc/grpc-js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_TS = join(ROOT, "packages/mcp-grpc-transport/src/server.ts");
const results = [];

function record(proof, ok, detail) {
  results.push({ proof, ok, detail });
  console.log(`${ok ? "OK" : "FAIL"} ${proof}: ${detail}`);
}

function rebuildTransport() {
  const r = spawnSync("npm", ["run", "build", "-w", "mcp-grpc-transport"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`mcp-grpc-transport build failed: ${r.stderr || r.stdout}`);
  }
}

/** Run a small Node script in a fresh process (avoids ESM module cache after rebuild). */
function runFresh(scriptBody, timeoutMs = 20_000) {
  const r = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", scriptBody + "\nprocess.exit(0);\n"],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env },
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    }
  );
  return {
    status: r.status ?? (r.signal ? 1 : 0),
    signal: r.signal || null,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    timedOut: Boolean(r.signal),
  };
}

async function loadTransport() {
  return import(join(ROOT, "packages/mcp-grpc-transport/dist/index.js"));
}

async function proof1DropAuthorize() {
  // Spec proof 1: drop authorizeMetadata → G1/G2 admit (no UNAUTHENTICATED).
  const { maybeStartGrpcMcpServer, callToolServerStreamingGrpc } = await loadTransport();
  process.env.ENABLE_GRPC = "1";
  process.env.ENABLE_GRPC_REFLECTION = "0";
  delete process.env.GRPC_TLS_CERT_PATH;
  delete process.env.GRPC_TLS_KEY_PATH;
  delete process.env.CLAWQL_TIER;

  const started = await maybeStartGrpcMcpServer({
    createMcpServer: () =>
      new McpServer({ name: "fault-1", version: "0.0.0" }, { capabilities: { tools: {} } }),
    // Intentional fault: no authorizeMetadata
    bindAddress: "127.0.0.1:0",
  });
  if (!started) throw new Error("expected gRPC server");
  try {
    const msgs = await callToolServerStreamingGrpc({
      address: started.address,
      credentials: grpc.credentials.createInsecure(),
      toolName: "search",
      arguments: { query: "x" },
    });
    record(
      "1 drop authorizeMetadata",
      true,
      `G1/G2 would go red: CallTool without auth admitted (${msgs.length} stream msgs, no UNAUTHENTICATED)`
    );
  } catch (e) {
    const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
    if (code === grpc.status.UNAUTHENTICATED) {
      record(
        "1 drop authorizeMetadata",
        false,
        "still UNAUTHENTICATED without authorizeMetadata — proof inconclusive"
      );
    } else {
      record(
        "1 drop authorizeMetadata",
        true,
        `G1/G2 would go red: auth did not refuse (error=${e instanceof Error ? e.message : String(e)})`
      );
    }
  } finally {
    await started.shutdown();
  }
}

async function proof2UnaryCallTool() {
  // Spec proof 2: force CallTool onto the unary auth-reject branch (pre-gRPC-S1).
  const orig = readFileSync(SERVER_TS, "utf8");
  // Proto already marks CallTool as responseStream; the S1 force-true is a fallback.
  // Fault: force CallTool onto the unary wrapper regardless of the service def.
  const faulted = orig.replace(
    "const streaming = methodIsResponseStream(serviceDef, method);",
    'const streaming = method === "CallTool" || method === "callTool" ? false : methodIsResponseStream(serviceDef, method); // D6a fault proof 2'
  );
  if (faulted === orig) {
    record(
      "2 unary CallTool branch",
      false,
      "could not locate streaming= methodIsResponseStream call site"
    );
    return;
  }
  writeFileSync(SERVER_TS, faulted);
  try {
    rebuildTransport();
    const child = runFresh(`
import * as grpc from "@grpc/grpc-js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { maybeStartGrpcMcpServer, callToolServerStreamingGrpc } from "./packages/mcp-grpc-transport/dist/index.js";

process.env.ENABLE_GRPC = "1";
process.env.ENABLE_GRPC_REFLECTION = "0";
delete process.env.GRPC_TLS_CERT_PATH;
delete process.env.GRPC_TLS_KEY_PATH;
delete process.env.CLAWQL_TIER;

let unhandled = 0;
process.on("unhandledRejection", () => { unhandled += 1; });

const started = await maybeStartGrpcMcpServer({
  createMcpServer: () =>
    new McpServer({ name: "fault-2", version: "0.0.0" }, { capabilities: { tools: {} } }),
  authorizeMetadata: async () => false,
  bindAddress: "127.0.0.1:0",
});
let clientCode = null;
let clientMsg = "";
let timedOut = false;
try {
  await Promise.race([
    callToolServerStreamingGrpc({
      address: started.address,
      credentials: grpc.credentials.createInsecure(),
      toolName: "search",
      arguments: { query: "x" },
    }),
    new Promise((_, rej) =>
      setTimeout(() => {
        timedOut = true;
        rej(new Error("client timeout — no clean UNAUTHENTICATED"));
      }, 2500)
    ),
  ]);
} catch (e) {
  clientCode = e && typeof e === "object" && "code" in e ? e.code : null;
  clientMsg = e instanceof Error ? e.message : String(e);
}
await new Promise((r) => setTimeout(r, 150));
try { await started.shutdown(); } catch { /* ignore */ }
console.log(JSON.stringify({ unhandled, clientCode, clientMsg, timedOut }));
process.exit(0);
`);
    let parsed = {};
    try {
      const lines = (child.stdout || "").trim().split("\n").filter(Boolean);
      parsed = JSON.parse(lines[lines.length - 1] || "{}");
    } catch {
      parsed = {};
    }
    if (child.timedOut) {
      parsed.timedOut = true;
      parsed.clientMsg = parsed.clientMsg || "spawnSync killed after timeout";
    }
    // With streaming=false, authorize=false hits callback(...) on a stream call →
    // TypeError / unhandledRejection, OR a non-UNAUTHENTICATED client failure.
    // Either way G1's clean "UNAUTHENTICATED + process stays up" assertion fails.
    const cleanUnauth =
      parsed.clientCode === grpc.status.UNAUTHENTICATED &&
      (parsed.unhandled ?? 0) === 0 &&
      !parsed.timedOut;
    const wentRed = !cleanUnauth;
    record(
      "2 unary CallTool branch",
      wentRed,
      wentRed
        ? `G1 would go red: CallTool-as-unary under authorize=false → unhandled=${parsed.unhandled ?? "?"} timedOut=${parsed.timedOut ?? false} clientCode=${parsed.clientCode ?? "n/a"} msg=${(parsed.clientMsg || child.stderr || "").slice(0, 160)}`
        : "still clean UNAUTHENTICATED — proof inconclusive (streaming path still active)"
    );
  } finally {
    writeFileSync(SERVER_TS, orig);
    rebuildTransport();
  }
}

async function proof3ClearRunWithAuthContext() {
  // Spec proof 3: without runWithAuthContext, park WORM lacks tenant/sub (G4 red).
  const home = await mkdtemp(join(tmpdir(), "clawql-d6a-fault3-"));
  process.env.CLAWQL_HOME = home;
  process.env.CLAWQL_PENDING_STORE = "sqlite";
  process.env.CLAWQL_WORM_ENABLED = "1";
  process.env.CLAWQL_WORM_LOCAL = "memory";
  process.env.CLAWQL_WORM_REMOTE = "memory";
  process.env.CLAWQL_WORM_RECONCILE_MS = "0";
  delete process.env.CLAWQL_TIER;

  const { bootProcessWormFromEnvEffect, resetProcessWormForTests } = await import("clawql-audit");
  const { Effect } = await import("effect");
  const { parkMandateExecute } = await import("clawql-api");
  const { runWithMcpRequestContext, getMcpRequestContext } = await import("clawql-core");

  await Effect.runPromise(resetProcessWormForTests());
  const trail = await Effect.runPromise(bootProcessWormFromEnvEffect());
  if (!trail) throw new Error("WORM boot failed");

  const risk = {
    level: "HIGH",
    policy: "mandate",
    source: "spec-default",
    reason: "fault-proof",
  };

  const withAls = await runWithMcpRequestContext(
    { sessionId: "grpc:subject-s", tenantId: "tenant-t", sub: "subject-s" },
    () =>
      parkMandateExecute({
        operationId: "patchItem",
        args: { id: "with-als" },
        risk,
        home,
      })
  );
  const withEntry = (await Effect.runPromise(trail.query({}))).find(
    (e) => e.type === "HUMAN_DECISION_REQUESTED" && e.metadata?.executionId === withAls.executionId
  );

  const ctxOutside = getMcpRequestContext();
  const withoutAls = await parkMandateExecute({
    operationId: "patchItem",
    args: { id: "no-als" },
    risk,
    home,
  });
  const withoutEntry = (await Effect.runPromise(trail.query({}))).find(
    (e) =>
      e.type === "HUMAN_DECISION_REQUESTED" && e.metadata?.executionId === withoutAls.executionId
  );

  const positiveOk =
    withEntry?.metadata?.tenantId === "tenant-t" && withEntry?.metadata?.sub === "subject-s";
  const faultLacksClaims =
    withoutEntry?.metadata?.tenantId == null && withoutEntry?.metadata?.sub == null;

  record(
    "3 clear runWithAuthContext",
    positiveOk && faultLacksClaims,
    positiveOk && faultLacksClaims
      ? `G4 would go red: with ALS stamps tenant/sub; without runWithAuthContext (no ALS) metadata lacks tenant/sub (ctx=${JSON.stringify(ctxOutside ?? null)})`
      : `inconclusive positiveOk=${positiveOk} faultLacksClaims=${faultLacksClaims} with=${JSON.stringify(withEntry?.metadata)} without=${JSON.stringify(withoutEntry?.metadata)}`
  );

  await Effect.runPromise(resetProcessWormForTests());
}

async function proof9SkipTlsRegulated() {
  // Spec proof 9 (G0 TLS): regulated without TLS must refuse; removing the check admits plaintext.
  process.env.ENABLE_GRPC = "1";
  process.env.ENABLE_GRPC_REFLECTION = "0";
  process.env.CLAWQL_TIER = "regulated";
  delete process.env.GRPC_TLS_CERT_PATH;
  delete process.env.GRPC_TLS_KEY_PATH;
  delete process.env.GRPC_ALLOW_INSECURE;

  const baseline = runFresh(`
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { maybeStartGrpcMcpServer } from "./packages/mcp-grpc-transport/dist/index.js";
process.env.ENABLE_GRPC = "1";
process.env.ENABLE_GRPC_REFLECTION = "0";
process.env.CLAWQL_TIER = "regulated";
delete process.env.GRPC_TLS_CERT_PATH;
delete process.env.GRPC_TLS_KEY_PATH;
delete process.env.GRPC_ALLOW_INSECURE;
try {
  await maybeStartGrpcMcpServer({
    createMcpServer: () =>
      new McpServer({ name: "fault-9", version: "0.0.0" }, { capabilities: { tools: {} } }),
    bindAddress: "127.0.0.1:0",
  });
  console.log(JSON.stringify({ refused: false }));
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  console.log(JSON.stringify({
    refused: /regulated.*gRPC TLS|requires gRPC TLS/i.test(msg),
    msg,
  }));
}
`);
  let base = {};
  try {
    base = JSON.parse((baseline.stdout || "").trim().split("\n").pop() || "{}");
  } catch {
    base = {};
  }
  if (!base.refused) {
    record(
      "9 skip TLS under regulated (G0)",
      false,
      `baseline did not refuse — cannot prove fault (stdout=${baseline.stdout} stderr=${baseline.stderr})`
    );
    delete process.env.CLAWQL_TIER;
    return;
  }

  const orig = readFileSync(SERVER_TS, "utf8");
  const faulted = orig.replace(
    /if \(tier === "regulated"\) \{\s*throw new Error\(\s*"CLAWQL_TIER=regulated requires gRPC TLS[^"]*"\s*\);\s*\}/s,
    "/* D6a fault proof 9: TLS require removed */"
  );
  if (faulted === orig) {
    record("9 skip TLS under regulated (G0)", false, "could not patch regulated TLS refuse");
    delete process.env.CLAWQL_TIER;
    return;
  }
  writeFileSync(SERVER_TS, faulted);
  try {
    rebuildTransport();
    const child = runFresh(`
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { maybeStartGrpcMcpServer } from "./packages/mcp-grpc-transport/dist/index.js";
process.env.ENABLE_GRPC = "1";
process.env.ENABLE_GRPC_REFLECTION = "0";
process.env.CLAWQL_TIER = "regulated";
delete process.env.GRPC_TLS_CERT_PATH;
delete process.env.GRPC_TLS_KEY_PATH;
delete process.env.GRPC_ALLOW_INSECURE;
try {
  const started = await maybeStartGrpcMcpServer({
    createMcpServer: () =>
      new McpServer({ name: "fault-9b", version: "0.0.0" }, { capabilities: { tools: {} } }),
    bindAddress: "127.0.0.1:0",
  });
  if (started) await started.shutdown();
  console.log(JSON.stringify({ admitted: Boolean(started) }));
} catch (e) {
  console.log(JSON.stringify({
    admitted: false,
    msg: e instanceof Error ? e.message : String(e),
  }));
}
`);
    let parsed = {};
    try {
      parsed = JSON.parse((child.stdout || "").trim().split("\n").pop() || "{}");
    } catch {
      parsed = {};
    }
    record(
      "9 skip TLS under regulated (G0)",
      Boolean(parsed.admitted),
      parsed.admitted
        ? "G0 would go red: regulated plaintext gRPC admitted after TLS refuse removed"
        : `server still refused after TLS patch: ${parsed.msg || child.stderr || child.stdout}`
    );
  } finally {
    writeFileSync(SERVER_TS, orig);
    rebuildTransport();
    delete process.env.CLAWQL_TIER;
  }
}

async function main() {
  console.log("D6a fault-removal proofs (1, 2, 3, 9)…");
  console.log("Note: review 'proof 8' is desktop DT3 (D6b); D6a uses proof 9 for G0 TLS.");
  await proof1DropAuthorize();
  await proof3ClearRunWithAuthContext();
  await proof9SkipTlsRegulated();
  await proof2UnaryCallTool();

  const md = [
    "# D6a fault-removal proofs",
    "",
    `Ran: ${new Date().toISOString()}`,
    "",
    "Spec proofs **1, 2, 3**, and **9** (G0 TLS). Spec proof **8** is desktop DT3 (D6b) — not in this PR.",
    "",
    "| Proof | Result | Detail |",
    "| --- | --- | --- |",
    ...results.map((r) => {
      const cell = (s) =>
        String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");
      return `| ${cell(r.proof)} | ${r.ok ? "row goes red / fault admits" : "FAILED"} | ${cell(r.detail)} |`;
    }),
    "",
    "## Rows that go red",
    "",
    ...results.filter((r) => r.ok).map((r) => `- **${r.proof}** → ${r.detail}`),
    "",
  ].join("\n");

  await mkdir("/opt/cursor/artifacts", { recursive: true });
  await writeFile("/opt/cursor/artifacts/d6a-fault-proofs.md", md);
  console.log("Wrote /opt/cursor/artifacts/d6a-fault-proofs.md");
  if (results.some((r) => !r.ok)) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
