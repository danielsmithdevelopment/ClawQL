#!/usr/bin/env node
/**
 * Before-scaling env + JSON-store inventory helper (agentable prep).
 *
 * - Does not deploy, migrate, or open production databases.
 * - Prints which fail-closed gates would fire from the current env.
 * - Optional `--home` inventories known `$CLAWQL_HOME` JSON paths (exist / missing / size).
 *
 * Usage:
 *   node scripts/ops/before-scaling-env-check.mjs
 *   node scripts/ops/before-scaling-env-check.mjs --home "$CLAWQL_HOME"
 *   node scripts/ops/before-scaling-env-check.mjs --json
 *
 * Exit: 0 when consistent; 1 when managed/multi-replica signals require Postgres
 *       or JetStream but the matching URL / require flag is incomplete for pending.
 *
 * Docs: docs/ops/before-scaling-postgres-jetstream.md
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const KNOWN_JSON_RELATIVE = [
  "Auth/identities.json",
  "Auth/api-keys.json",
  "Auth/account-deletion-jobs.json",
  "Payments/credits-ledger.json",
  "Payments/org-credits.json",
  "Payments/directory.json",
  "Payments/contacts.json",
  "Payments/money-requests.json",
  "Payments/usage.json",
  "Payments/step-up-totp.json",
  "Payments/accounting-map.json",
  "Inference/virtual-keys.json",
  "Inference/tier-map.json",
  "Inference/fallback-chains.json",
  "Inference/pipeline.json",
  "operation-risk.json",
  "sync.json",
];

function truthyFlag(raw) {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function surfaceManaged(env) {
  const surface = (
    env.CLAWQL_CONSOLE_SURFACE ??
    env.NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE ??
    env.CLAWQL_MANAGED_GATEWAY ??
    ""
  )
    .trim()
    .toLowerCase();
  return surface === "managed" || surface === "cloud" || surface === "1" || surface === "true";
}

function gatewayReplicas(env) {
  const n = Number(env.CLAWQL_GATEWAY_REPLICAS?.trim() || "1");
  return Number.isFinite(n) ? n : 1;
}

function requiresPendingPostgres(env) {
  if (truthyFlag(env.CLAWQL_PENDING_REQUIRE_POSTGRES)) return true;
  if (truthyFlag(env.CLAWQL_MANAGED_GATEWAY)) return true;
  const surface = (env.CLAWQL_CONSOLE_SURFACE ?? "").trim().toLowerCase();
  if (surface === "cloud" || surface === "managed") return true;
  return gatewayReplicas(env) > 1;
}

function requiresJetStream(env) {
  if (truthyFlag(env.CLAWQL_EVENTS_REQUIRE_JETSTREAM)) return true;
  if (surfaceManaged(env)) return true;
  return gatewayReplicas(env) > 1;
}

function parseArgs(argv) {
  let home = null;
  let asJson = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") asJson = true;
    else if (a === "--home") {
      home = argv[++i] ?? null;
    } else if (a.startsWith("--home=")) {
      home = a.slice("--home=".length) || null;
    } else if (a === "--help" || a === "-h") {
      console.log(`Usage: node scripts/ops/before-scaling-env-check.mjs [--home DIR] [--json]`);
      process.exit(0);
    } else {
      console.error(`Unknown arg: ${a}`);
      process.exit(2);
    }
  }
  return { home, asJson };
}

function inventoryHome(home) {
  return KNOWN_JSON_RELATIVE.map((rel) => {
    const path = join(home, rel);
    if (!existsSync(path)) {
      return { path: rel, absolute: path, status: "missing" };
    }
    try {
      const st = statSync(path);
      return {
        path: rel,
        absolute: path,
        status: "present",
        bytes: st.size,
        mtimeMs: st.mtimeMs,
      };
    } catch (err) {
      return {
        path: rel,
        absolute: path,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

function main() {
  const { home, asJson } = parseArgs(process.argv);
  const env = process.env;

  const pendingRequired = requiresPendingPostgres(env);
  const jetstreamRequired = requiresJetStream(env);
  const pendingUrl = (env.CLAWQL_PENDING_DATABASE_URL ?? "").trim();
  const pendingStore = (env.CLAWQL_PENDING_STORE ?? "").trim().toLowerCase() || "(unset)";
  const natsUrl = (env.CLAWQL_NATS_URL ?? "").trim();

  const issues = [];
  if (pendingRequired && !pendingUrl) {
    issues.push(
      "Pending Postgres is required (managed / replicas / CLAWQL_PENDING_REQUIRE_POSTGRES) but CLAWQL_PENDING_DATABASE_URL is empty — open will fail-closed."
    );
  }
  if (pendingRequired && (pendingStore === "sqlite" || pendingStore === "file" || pendingStore === "json")) {
    issues.push(
      `CLAWQL_PENDING_STORE=${pendingStore} is set, but managed multi-node ignores non-postgres backends (forced postgres).`
    );
  }
  if (jetstreamRequired && !truthyFlag(env.CLAWQL_EVENTS_REQUIRE_JETSTREAM) && !natsUrl) {
    // Soft note: require may come from replicas/surface; NATS URL is operational hint only.
    issues.push(
      "JetStream is required by surface/replicas, but CLAWQL_NATS_URL is empty — confirm EventStreamPublisher wiring before scaling."
    );
  }

  const report = {
    ok: issues.length === 0,
    gates: {
      pendingPostgresRequired: pendingRequired,
      jetStreamRequired: jetstreamRequired,
      gatewayReplicas: gatewayReplicas(env),
      consoleSurface: (env.CLAWQL_CONSOLE_SURFACE ?? "").trim() || "(unset)",
      managedGateway: (env.CLAWQL_MANAGED_GATEWAY ?? "").trim() || "(unset)",
      eventsRequireJetstream: (env.CLAWQL_EVENTS_REQUIRE_JETSTREAM ?? "").trim() || "(unset)",
      pendingRequirePostgres: (env.CLAWQL_PENDING_REQUIRE_POSTGRES ?? "").trim() || "(unset)",
      pendingStore,
      pendingDatabaseUrlSet: Boolean(pendingUrl),
      natsUrlSet: Boolean(natsUrl),
    },
    issues,
    inventory: home ? inventoryHome(home) : null,
    docs: "docs/ops/before-scaling-postgres-jetstream.md",
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("Before-scaling env check (no deploy)\n");
    console.log(`  pending Postgres required: ${report.gates.pendingPostgresRequired}`);
    console.log(`  JetStream required:         ${report.gates.jetStreamRequired}`);
    console.log(`  CLAWQL_GATEWAY_REPLICAS:    ${report.gates.gatewayReplicas}`);
    console.log(`  CLAWQL_PENDING_STORE:       ${report.gates.pendingStore}`);
    console.log(`  PENDING_DATABASE_URL set:   ${report.gates.pendingDatabaseUrlSet}`);
    console.log(`  CLAWQL_NATS_URL set:        ${report.gates.natsUrlSet}`);
    if (issues.length) {
      console.log("\nIssues:");
      for (const i of issues) console.log(`  - ${i}`);
    } else {
      console.log("\nNo env inconsistencies detected for current signals.");
    }
    if (report.inventory) {
      console.log(`\nJSON inventory under ${home}:`);
      for (const row of report.inventory) {
        if (row.status === "present") {
          console.log(`  present  ${row.path}  (${row.bytes} bytes)`);
        } else if (row.status === "missing") {
          console.log(`  missing  ${row.path}`);
        } else {
          console.log(`  error    ${row.path}  ${row.error}`);
        }
      }
    }
    console.log(`\nSee ${report.docs}`);
  }

  process.exit(report.ok ? 0 : 1);
}

main();
