/**
 * Docker, Postgres, Caddy HA, rolling-deploy, audit-fault, and canary-search
 * helpers for the T22 production-image launch journey.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { request } from "./http.mjs";

const execFileAsync = promisify(execFile);

export const POSTGRES_CONTAINER = "clawql-journey-postgres";
export const POSTGRES_USER = "clawql_owner";
export const POSTGRES_PASSWORD = "clawql_owner_pw";
export const POSTGRES_DB = "clawql_journey";

export async function docker(args, opts = {}) {
  return execFileAsync("docker", args, { maxBuffer: 20 * 1024 * 1024, ...opts });
}

export async function dockerCapture(args, opts = {}) {
  try {
    const { stdout, stderr } = await docker(args, opts);
    return { commandFailed: false, output: `${stdout}\n${stderr}` };
  } catch (err) {
    const output = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err instanceof Error ? err.message : String(err)}`;
    return { commandFailed: true, output };
  }
}

export async function containerLogs(name) {
  try {
    const { stdout, stderr } = await docker(["logs", name]);
    return `${stdout}\n${stderr}`;
  } catch (err) {
    return String(err);
  }
}

export async function assertContainerNoHarness(containerName) {
  const envDump = await docker(["inspect", containerName, "--format", "{{json .Config.Env}}"]);
  if (String(envDump.stdout).includes("CLAWQL_E2E_HARNESS=1")) {
    throw new Error(`${containerName} container has CLAWQL_E2E_HARNESS=1`);
  }
  if (String(envDump.stdout).includes("CLAWQL_MANAGED_AUTH_MOCK=1")) {
    throw new Error(`${containerName} container has CLAWQL_MANAGED_AUTH_MOCK=1`);
  }
  if (String(envDump.stdout).includes("CLAWQL_DESKTOP_MANAGED_FIXTURE=1")) {
    throw new Error(`${containerName} container has CLAWQL_DESKTOP_MANAGED_FIXTURE=1`);
  }
}

export async function psql(sql, { extraArgs = [] } = {}) {
  const { stdout } = await docker([
    "exec",
    "-e",
    `PGPASSWORD=${POSTGRES_PASSWORD}`,
    POSTGRES_CONTAINER,
    "psql",
    "-h",
    "127.0.0.1",
    "-p",
    "5432",
    "-U",
    POSTGRES_USER,
    "-d",
    POSTGRES_DB,
    "-v",
    "ON_ERROR_STOP=1",
    "-At",
    ...extraArgs,
    "-c",
    sql,
  ]);
  return stdout.trim();
}

/**
 * Step 14 (T45): make the real audit store fail closed without any harness flag.
 * - In Postgres state mode: attaches a temporary BEFORE INSERT trigger on
 *   `public.clawql_audit_chain` so every audit append fails.
 * - In file mode fallback: makes `audit-chain.jsonl` and its parent directory read-only.
 */
export async function injectAuditLogFailure({
  consoleContainers = ["clawql-journey-console"],
} = {}) {
  const hasPgAudit =
    (await psql("SELECT to_regclass('public.clawql_audit_chain') IS NOT NULL;")) === "t";
  if (hasPgAudit) {
    await psql(`
      CREATE OR REPLACE FUNCTION journey_fail_audit_insert_fn()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        RAISE EXCEPTION 'journey injected audit failure';
      END;
      $$;
      DROP TRIGGER IF EXISTS journey_fail_audit_insert ON public.clawql_audit_chain;
      CREATE TRIGGER journey_fail_audit_insert
        BEFORE INSERT ON public.clawql_audit_chain
        FOR EACH ROW
        EXECUTE FUNCTION journey_fail_audit_insert_fn();
    `);
    return { mode: "postgres" };
  }

  for (const ctr of consoleContainers) {
    await dockerCapture([
      "exec",
      "-u",
      "0",
      ctr,
      "sh",
      "-c",
      'for f in /data/clawql/orgs/*/Dashboard/audit-chain.jsonl; do [ -e "$f" ] && chmod 0444 "$f"; done; for d in /data/clawql/orgs/*/Dashboard; do [ -d "$d" ] && chmod 0555 "$d"; done; true',
    ]);
  }
  return { mode: "fs" };
}

export async function restoreAuditLog({ consoleContainers = ["clawql-journey-console"] } = {}) {
  await psql(`
    DROP TRIGGER IF EXISTS journey_fail_audit_insert ON public.clawql_audit_chain;
    DROP FUNCTION IF EXISTS journey_fail_audit_insert_fn();
  `).catch(() => undefined);

  for (const ctr of consoleContainers) {
    await dockerCapture([
      "exec",
      "-u",
      "0",
      ctr,
      "sh",
      "-c",
      'for d in /data/clawql/orgs/*/Dashboard; do [ -d "$d" ] && chmod 0755 "$d"; done; for f in /data/clawql/orgs/*/Dashboard/audit-chain.jsonl; do [ -e "$f" ] && chmod 0644 "$f"; done; true',
    ]);
  }
}

/**
 * Step 17: scan every user table in Postgres (both text/jsonb and raw bytea columns)
 * for the deleted org's canary word.
 */
export async function scanPostgresForCanary(canary) {
  const token = String(canary ?? "").trim();
  if (!token) throw new Error("scanPostgresForCanary requires a non-empty canary");
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(token)) {
    throw new Error(`canary word contains unexpected characters: ${token}`);
  }

  const tablesRaw = await psql(`
    SELECT table_schema || '.' || table_name
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE'
      AND table_schema NOT IN ('pg_catalog', 'information_schema')
    ORDER BY table_schema, table_name;
  `);
  const tables = tablesRaw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const matches = [];
  for (const fqtn of tables) {
    const [schema, table] = fqtn.split(".");
    const safeSchema = `"${schema.replace(/"/g, '""')}"`;
    const safeTable = `"${table.replace(/"/g, '""')}"`;

    // Check text/jsonb representation of every row.
    const textHits = Number(
      await psql(
        `SELECT count(*) FROM ${safeSchema}.${safeTable} t WHERE position('${token}' in (row_to_json(t)::text)) > 0;`
      )
    );
    if (textHits > 0) {
      matches.push({ table: fqtn, hits: textHits, kind: "row_text" });
      continue;
    }

    // Also scan any bytea columns directly (e.g. clawql_document_staging raw bytes).
    const byteaColsRaw = await psql(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = '${schema.replace(/'/g, "''")}'
        AND table_name = '${table.replace(/'/g, "''")}'
        AND data_type = 'bytea';
    `);
    const byteaCols = byteaColsRaw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (const col of byteaCols) {
      const safeCol = `"${col.replace(/"/g, '""')}"`;
      const byteaHits = Number(
        await psql(
          `SELECT count(*) FROM ${safeSchema}.${safeTable} WHERE ${safeCol} IS NOT NULL AND position(convert_to('${token}', 'UTF8') in ${safeCol}) > 0;`
        )
      );
      if (byteaHits > 0) {
        matches.push({ table: fqtn, hits: byteaHits, kind: `bytea:${col}` });
        break;
      }
    }
  }

  return {
    scannedTables: tables.length,
    tables,
    matches,
  };
}

/**
 * Step 17: scan the entire disk inside console and gateway containers (`/data/clawql`
 * and `/tmp`) for the deleted org's canary word, including binary files (SQLite, PDFs).
 */
export async function scanContainersDiskForCanary(
  canary,
  containers = ["clawql-journey-console", "clawql-journey-gateway"]
) {
  const token = String(canary ?? "").trim();
  if (!token) throw new Error("scanContainersDiskForCanary requires a non-empty canary");
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(token)) {
    throw new Error(`canary word contains unexpected characters: ${token}`);
  }

  const diskMatches = [];
  let scannedRoots = 0;

  for (const ctr of containers) {
    const inspect = await dockerCapture(["inspect", "-f", "{{.State.Running}}", ctr]);
    if (inspect.commandFailed || !inspect.output.includes("true")) continue;

    // Node script inside the container recursively scans every regular file under
    // /data/clawql and /tmp for exact byte matches (catches SQLite, JSON, PDF, text).
    const scanner = `
      const fs = require("node:fs");
      const path = require("node:path");
      const needle = Buffer.from(${JSON.stringify(token)}, "utf8");
      const roots = ["/data/clawql", "/tmp"];
      let rootCount = 0;
      const hits = [];
      function walk(dir) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walk(full);
          } else if (ent.isFile()) {
            try {
              const data = fs.readFileSync(full);
              if (data.indexOf(needle) !== -1) hits.push(full);
            } catch {}
          }
        }
      }
      for (const r of roots) {
        if (fs.existsSync(r)) {
          rootCount++;
          walk(r);
        }
      }
      process.stdout.write(JSON.stringify({ rootCount, hits }));
    `;
    let res;
    try {
      res = await docker(["exec", ctr, "node", "-e", scanner]);
    } catch {
      res = await docker(["exec", ctr, "/usr/local/bin/bun", "-e", scanner]);
    }
    const parsed = JSON.parse(String(res.stdout).trim());
    scannedRoots += Number(parsed.rootCount ?? 0);
    for (const hit of parsed.hits ?? []) {
      diskMatches.push(`${ctr}:${hit}`);
    }
  }

  return { scannedRoots, diskMatches };
}

/**
 * Wait for an HTTP endpoint to respond with a non-5xx / valid status code.
 */
export async function waitForHttpReady(url, { timeoutMs = 90_000, method = "GET", body } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await request(url, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      if (res.status >= 100 && res.status < 600) {
        return res.status;
      }
      lastError = `status ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Endpoint ${url} did not become ready within ${timeoutMs}ms (${lastError})`);
}

/**
 * Probe a Caddy load-balanced endpoint multiple times and collect every
 * `X-Journey-Upstream` header returned.
 */
export async function probeUpstreams(url, { count = 8, method = "GET", body } = {}) {
  const upstreams = [];
  for (let i = 0; i < count; i++) {
    const res = await request(url, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const upstream = res.headers.get("x-journey-upstream") ?? "";
    if (upstream) upstreams.push(upstream);
  }
  return upstreams;
}

/**
 * Reload Caddy inside `clawql-journey-lb` with a specific Caddyfile path mounted
 * under `/etc/caddy/` (zero-downtime reload for Step 21 rolling deploy).
 */
export async function reloadCaddyConfig(caddyConfigPath, containerName = "clawql-journey-lb") {
  await docker([
    "exec",
    containerName,
    "caddy",
    "reload",
    "--config",
    caddyConfigPath,
    "--adapter",
    "caddyfile",
  ]);
}
