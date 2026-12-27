#!/usr/bin/env node
/**
 * T32 items 2 & 3: Verify `pg_dumpall --roles-only --no-role-passwords` output
 * contains all required ClawQL roles (and zero password hashes) and sanitize
 * roles SQL for idempotent, passwordless restore onto a brand-new empty
 * Postgres server.
 *
 * Strict restore allowlist: ONLY `clawql_*` roles, memberships between
 * `clawql_*` roles, and safe built-in Postgres predefined roles (such as
 * `pg_read_all_data`) granted to `clawql_*` roles are emitted. Hosted-provider
 * roles (`rdsadmin`, `supabase_admin`, `cloudsqlsuperuser`, `postgres`, etc.)
 * are never recreated or altered during restore.
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REQUIRED_ROLES = [
  "clawql_state_tenant",
  "clawql_state_system",
  "clawql_state_path_reader",
  "clawql_state_control_sweeper",
  "clawql_state_admin",
  "clawql_state_app",
  "clawql_state_system_login",
];

/** Built-in PostgreSQL predefined roles safe to preserve when granted to a `clawql_*` role. */
export const SAFE_PG_PREDEFINED_ROLES = new Set([
  "pg_read_all_data",
  "pg_read_all_stats",
  "pg_stat_scan_tables",
  "pg_monitor",
]);

export function isClawqlRoleName(roleName) {
  return typeof roleName === "string" && /^clawql_[a-zA-Z0-9_]+$/.test(roleName);
}

function stripQuotes(ident) {
  const s = ident.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/""/g, '"');
  }
  return s;
}

function escapeSqlLiteral(val) {
  return val.replace(/'/g, "''");
}

function escapeSqlIdent(val) {
  return `"${val.replace(/"/g, '""')}"`;
}

export function extractCreatedRoles(sqlText) {
  const roles = new Set();
  const re = /^\s*CREATE\s+ROLE\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\b/gim;
  for (const match of sqlText.matchAll(re)) {
    if (match[1]) roles.add(stripQuotes(match[1]));
  }
  return roles;
}

export function verifyRolesDump(sqlText, requiredRoles = DEFAULT_REQUIRED_ROLES) {
  if (!sqlText || !sqlText.trim()) {
    throw new Error("postgres-roles.sql is empty");
  }
  if (/\b(?:ENCRYPTED\s+)?PASSWORD\s+'[^']*'/i.test(sqlText)) {
    throw new Error(
      "postgres-roles.sql contains PASSWORD clauses; dump must use `pg_dumpall --roles-only --no-role-passwords`"
    );
  }
  const found = extractCreatedRoles(sqlText);
  const missing = requiredRoles.filter((role) => !found.has(role));
  if (missing.length > 0) {
    throw new Error(
      `postgres-roles.sql is missing required ClawQL roles: ${missing.join(", ")} (found: ${Array.from(found).sort().join(", ") || "none"})`
    );
  }
  return {
    ok: true,
    requiredCount: requiredRoles.length,
    rolesFound: Array.from(found).sort(),
  };
}

/**
 * Prepare a `pg_dumpall --roles-only` file for safe, idempotent, passwordless
 * restore onto a brand-new empty Postgres server.
 *
 * Strictly allowlists:
 *   - Safe session header `SET` statements (excluding PG 17+ `transaction_timeout`)
 *   - `CREATE ROLE` / `ALTER ROLE` for `clawql_*` roles only (passwordless, no `SUPERUSER`)
 *   - `GRANT <role> TO <grantee>` ONLY when `<grantee>` is `clawql_*` AND `<role>` is
 *     either `clawql_*` or a safe built-in PostgreSQL predefined role (`pg_read_all_data`, etc.)
 *
 * All hosted-provider roles (`rdsadmin`, `supabase_admin`, `cloudsqlsuperuser`,
 * `postgres`, etc.) and any memberships involving them are dropped.
 */
export function sanitizeRolesDumpForRestore(sqlText, opts = {}) {
  const currentUser = typeof opts.currentUser === "string" ? opts.currentUser.trim() : "";
  const lines = sqlText.split(/\r?\n/);
  const out = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Keep safe session SET headers (strip PG 17+ transaction_timeout for PG <= 16 compat).
    if (/^SET\s+/i.test(trimmed)) {
      if (/^SET\s+transaction_timeout\s*=\s*0;\s*$/i.test(trimmed)) continue;
      if (/^SET\s+(?:default_transaction_read_only|client_encoding|standard_conforming_strings)\s*=/i.test(trimmed)) {
        out.push(trimmed);
      }
      continue;
    }

    // Strip any PASSWORD clause defensively so passwords are never written from backups.
    let line = trimmed.replace(/\s+(?:ENCRYPTED\s+)?PASSWORD\s+'(?:''|[^'])*'/gi, "");

    // 1. CREATE ROLE: strictly `clawql_*` roles only (idempotent).
    const createMatch = line.match(
      /^CREATE\s+ROLE\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s*;\s*$/i
    );
    if (createMatch?.[1]) {
      const roleName = stripQuotes(createMatch[1]);
      if (!isClawqlRoleName(roleName) || roleName === currentUser) {
        continue;
      }
      out.push(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${escapeSqlLiteral(roleName)}') THEN CREATE ROLE ${escapeSqlIdent(roleName)}; END IF; END $$;`
      );
      continue;
    }

    // 2. ALTER ROLE: strictly `clawql_*` roles only, never SUPERUSER.
    const alterMatch = line.match(
      /^ALTER\s+ROLE\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\b/i
    );
    if (alterMatch?.[1]) {
      const roleName = stripQuotes(alterMatch[1]);
      if (!isClawqlRoleName(roleName) || roleName === currentUser) {
        continue;
      }
      if (/\bSUPERUSER\b/i.test(line) && !/\bNOSUPERUSER\b/i.test(line)) {
        continue;
      }
      out.push(line);
      continue;
    }

    // 3. GRANT <role> TO <grantee>: strictly `clawql_*` grantee and either
    //    `clawql_*` role or safe built-in Postgres predefined role (e.g. pg_read_all_data).
    const grantMatch = line.match(
      /^GRANT\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s+TO\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\b/i
    );
    if (grantMatch?.[1] && grantMatch?.[2]) {
      const granted = stripQuotes(grantMatch[1]);
      const grantee = stripQuotes(grantMatch[2]);
      if (!isClawqlRoleName(grantee) || grantee === currentUser) {
        continue;
      }
      if (!isClawqlRoleName(granted) && !SAFE_PG_PREDEFINED_ROLES.has(granted)) {
        continue;
      }
      if (granted === grantee) continue;
      line = line.replace(/\s+GRANTED\s+BY\s+(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)/gi, "");
      out.push(line);
      continue;
    }

    // All other statements (provider roles, tablespaces, comments on non-clawql roles) are dropped.
  }

  return `${out.join("\n")}\n`;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "verify" && rest.length >= 1) {
    const sqlText = await readFile(resolve(rest[0]), "utf8");
    const envRoles = process.env.CLAWQL_BACKUP_REQUIRED_ROLES?.trim();
    const requiredRoles = envRoles
      ? envRoles
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_REQUIRED_ROLES;
    const res = verifyRolesDump(sqlText, requiredRoles);
    console.log(JSON.stringify(res));
    return;
  }
  if (cmd === "prepare-restore" && rest.length >= 2) {
    const sqlText = await readFile(resolve(rest[0]), "utf8");
    let currentUser = "";
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--current-user") {
        currentUser = rest[i + 1] ?? "";
        i += 1;
      }
    }
    const prepared = sanitizeRolesDumpForRestore(sqlText, { currentUser });
    await writeFile(resolve(rest[1]), prepared, { encoding: "utf8", mode: 0o600 });
    console.log(JSON.stringify({ ok: true, outPath: resolve(rest[1]) }));
    return;
  }
  console.error(
    "Usage: node scripts/ops/postgres-roles-dump.mjs <verify <roles.sql> | prepare-restore <in.sql> <out.sql> [--current-user <u>]>"
  );
  process.exit(1);
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[postgres-roles-dump] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
