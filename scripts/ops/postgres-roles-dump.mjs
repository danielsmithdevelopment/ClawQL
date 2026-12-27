#!/usr/bin/env node
/**
 * T32 items 2 & 3: Verify `pg_dumpall --roles-only --no-role-passwords` output
 * contains all required ClawQL roles (and zero password hashes) and sanitize
 * roles SQL for idempotent, passwordless restore onto a brand-new empty
 * Postgres server.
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
 * restore onto a brand-new empty Postgres server (even if the target server
 * uses a different bootstrap superuser name such as `postgres` vs `clawql`).
 */
export function sanitizeRolesDumpForRestore(sqlText, opts = {}) {
  const skipRoles = new Set(
    [opts.currentUser, opts.sourceSuperuser, "postgres"]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim())
  );

  const lines = sqlText.split(/\r?\n/);
  const out = [];

  for (const rawLine of lines) {
    // Strip PG 17+ GUC header if restoring into PG <= 16.
    if (/^\s*SET\s+transaction_timeout\s*=\s*0;\s*$/i.test(rawLine)) {
      continue;
    }

    // Strip any PASSWORD clause defensively so passwords are never written from backups.
    let line = rawLine.replace(/\s+(?:ENCRYPTED\s+)?PASSWORD\s+'(?:''|[^'])*'/gi, "");

    // Skip CREATE ROLE / ALTER ROLE for existing bootstrap/superuser accounts.
    const createMatch = line.match(
      /^\s*CREATE\s+ROLE\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s*;\s*$/i
    );
    if (createMatch?.[1]) {
      const roleName = stripQuotes(createMatch[1]);
      if (skipRoles.has(roleName)) {
        continue;
      }
      out.push(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${escapeSqlLiteral(roleName)}') THEN CREATE ROLE ${escapeSqlIdent(roleName)}; END IF; END $$;`
      );
      continue;
    }

    const alterMatch = line.match(
      /^\s*ALTER\s+ROLE\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\b/i
    );
    if (alterMatch?.[1]) {
      const roleName = stripQuotes(alterMatch[1]);
      if (skipRoles.has(roleName)) {
        continue;
      }
      // Never grant SUPERUSER from a roles dump during restore.
      if (/\bSUPERUSER\b/i.test(line) && !/\bNOSUPERUSER\b/i.test(line)) {
        continue;
      }
      out.push(line);
      continue;
    }

    // Strip `GRANTED BY <old_bootstrap_role>` from GRANT role memberships so
    // restoring onto a brand-new server with a different bootstrap user succeeds.
    const grantMatch = line.match(
      /^\s*GRANT\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s+TO\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\b/i
    );
    if (grantMatch?.[1] && grantMatch?.[2]) {
      const granted = stripQuotes(grantMatch[1]);
      const grantee = stripQuotes(grantMatch[2]);
      if (skipRoles.has(grantee)) {
        continue;
      }
      line = line.replace(/\s+GRANTED\s+BY\s+(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)/gi, "");
      if (granted === grantee) continue;
      out.push(line);
      continue;
    }

    out.push(line);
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
    let sourceSuperuser = "";
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--current-user") {
        currentUser = rest[i + 1] ?? "";
        i += 1;
      } else if (rest[i] === "--source-superuser") {
        sourceSuperuser = rest[i + 1] ?? "";
        i += 1;
      }
    }
    const prepared = sanitizeRolesDumpForRestore(sqlText, { currentUser, sourceSuperuser });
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
