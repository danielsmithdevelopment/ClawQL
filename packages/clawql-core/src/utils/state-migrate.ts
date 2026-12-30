/**
 * Copy JSON object stores from `$CLAWQL_HOME` files into `clawql_state`.
 * Leaves copied allowlisted files as a read-only copy. Only paths on the
 * Postgres allowlist are copied. Every other JSON file stays on disk and writable.
 *
 * Safe to run again at any time, also after the app has used the database:
 *  - a read-only file was copied by an earlier run, so its rows are current and
 *    are left alone, including rows deleted since;
 *  - deletion records are merged, never replaced, and their files stay writable;
 *  - a file an earlier version made read-only by mistake becomes writable again.
 */

import { createHash } from "node:crypto";
import { chmod, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  agentSessionIndexBody,
  decryptAgentSessionThread,
  encryptAgentSessionThread,
  isSafeAgentSessionId,
  parseAgentSessionIndex,
} from "./agent-session-secrets.js";
import { decryptOrgCreditsBody, encryptOrgCreditsBody } from "./org-credits-secrets.js";
import {
  canonicalStatePath,
  isDiskOnlySecretStatePath,
  isPostgresAllowlistedStatePath,
  listPostgresJsonStatePaths,
  orgIdFromStatePath,
  readPostgresJsonObject,
  readPostgresJsonStateRow,
  resolveStateHome,
  stateDatabaseUrl,
  wasWronglyMigratedToPostgres,
  writePostgresJsonObject,
} from "./postgres-json-state.js";
import { importVaultErasureRecordFile, isVaultErasureRecordPath } from "./vault-erasure-records.js";

export type StateMigrateStoreResult = {
  readonly path: string;
  readonly orgId: string | null;
  readonly count: number;
  readonly hash: string;
  readonly skipped?: string;
  /** Copied by an earlier run. Postgres has the current data, so nothing was changed. */
  readonly alreadyMigrated?: true;
};

export type StateMigrateResult = {
  readonly dryRun: boolean;
  readonly stores: readonly StateMigrateStoreResult[];
  /** Files that were read-only by mistake and are writable again (or would be, in a dry run). */
  readonly repaired: readonly string[];
};

async function isReadOnly(file: string): Promise<boolean> {
  return ((await stat(file)).mode & 0o222) === 0;
}

const SKIP_DIR_NAMES = new Set(["agent-workspaces", "node_modules", ".git"]);

function canonicalJson(value: Record<string, unknown>): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = sortKeys(obj[key]);
    }
    return out;
  }
  return value;
}

export function hashJsonObject(value: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function countTopLevel(value: Record<string, unknown>): number {
  return Object.keys(value).length;
}

async function walkJsonFiles(root: string, dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw e;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIR_NAMES.has(ent.name)) continue;
      await walkJsonFiles(root, full, out);
      continue;
    }
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    out.push(full);
  }
}

function parseStoreObject(path: string, raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`corrupt JSON object file: ${path}`, { cause });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`corrupt JSON object file (expected object): ${path}`);
  }
  return parsed as Record<string, unknown>;
}

function orgCreditsIndexPath(home: string): string {
  return join(home, "Payments", "org-credits.json");
}

function orgCreditsOrgPath(home: string, orgId: string): string {
  return join(home, "orgs", orgId, "Payments", "org-credits.json");
}

function sessionThreadPath(journalPath: string, sessionId: string): string {
  return join(dirname(journalPath), "agent-sessions", `${sessionId}.json`);
}

async function writeEncryptedRowIfNeeded(
  path: string,
  storedBody: Record<string, unknown>,
  plaintext: Record<string, unknown>,
  decryptStored: (body: Record<string, unknown>) => Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  dryRun: boolean
): Promise<void> {
  if (dryRun) return;
  const existing = await readPostgresJsonStateRow(path, env);
  const wantHash = hashJsonObject(plaintext);
  if (existing) {
    const haveHash = hashJsonObject(decryptStored(existing.body));
    if (haveHash !== wantHash) {
      throw new Error(
        `state migrate hash mismatch for ${canonicalStatePath(path, resolveStateHome(env))}: file ${wantHash} database ${haveHash}`
      );
    }
    return;
  }
  await writePostgresJsonObject(path, storedBody, env);
  const stored = await readPostgresJsonStateRow(path, env);
  if (!stored) {
    throw new Error(
      `state migrate failed to read back ${canonicalStatePath(path, resolveStateHome(env))}`
    );
  }
  const storedHash = hashJsonObject(decryptStored(stored.body));
  if (storedHash !== wantHash) {
    throw new Error(
      `state migrate hash mismatch for ${canonicalStatePath(path, resolveStateHome(env))}: file ${wantHash} database ${storedHash}`
    );
  }
}

async function migrateOrgCreditsFile(
  file: string,
  home: string,
  env: NodeJS.ProcessEnv,
  dryRun: boolean
): Promise<StateMigrateStoreResult> {
  const raw = await readFile(file, "utf8");
  const body = parseStoreObject(file, raw);
  const decrypted = decryptOrgCreditsBody(body, env);
  const hash = hashJsonObject(decrypted);
  const count = countTopLevel(decrypted);
  const pathOrgId = orgIdFromStatePath(file, home);
  const orgs =
    decrypted.orgs && typeof decrypted.orgs === "object" && !Array.isArray(decrypted.orgs)
      ? (decrypted.orgs as Record<string, Record<string, unknown>>)
      : null;
  if (!orgs) {
    throw new Error(`corrupt JSON object file (expected orgs object): ${file}`);
  }

  if (pathOrgId) {
    const org = orgs[pathOrgId] ?? Object.values(orgs)[0];
    if (!org) {
      throw new Error(`corrupt org credits store (expected orgs object): ${file}`);
    }
    const orgId = typeof org.orgId === "string" && org.orgId.trim() ? org.orgId.trim() : pathOrgId;
    const plaintext = { version: 1, orgs: { [orgId]: org } };
    const stored = encryptOrgCreditsBody(plaintext, env);
    await writeEncryptedRowIfNeeded(
      orgCreditsOrgPath(home, orgId),
      stored,
      plaintext,
      (row) => decryptOrgCreditsBody(row, env),
      env,
      dryRun
    );
    if (!dryRun) {
      const indexPath = orgCreditsIndexPath(home);
      const current = (await readPostgresJsonObject(indexPath, env)) ?? {
        version: 1,
        orgIds: [],
      };
      const ids = Array.isArray(current.orgIds)
        ? current.orgIds.filter((id): id is string => typeof id === "string")
        : [];
      if (!ids.includes(orgId)) ids.push(orgId);
      ids.sort();
      await writePostgresJsonObject(indexPath, { version: 1, orgIds: ids }, env);
      await chmod(file, 0o444);
    }
    return { path: resolve(file), orgId: pathOrgId, count, hash };
  }

  const orgIds = Object.keys(orgs).sort();
  for (const orgId of orgIds) {
    const org = orgs[orgId];
    if (!org || typeof org !== "object") {
      throw new Error(`corrupt org credits store (expected org object): ${file}`);
    }
    const plaintext = { version: 1, orgs: { [orgId]: org } };
    const stored = encryptOrgCreditsBody(plaintext, env);
    await writeEncryptedRowIfNeeded(
      orgCreditsOrgPath(home, orgId),
      stored,
      plaintext,
      (row) => decryptOrgCreditsBody(row, env),
      env,
      dryRun
    );
  }
  if (!dryRun) {
    const indexPath = orgCreditsIndexPath(home);
    const existingIndex = await readPostgresJsonObject(indexPath, env);
    if (existingIndex) {
      const have = Array.isArray(existingIndex.orgIds)
        ? existingIndex.orgIds.filter((id): id is string => typeof id === "string").sort()
        : [];
      if (hashJsonObject({ version: 1, orgIds: have }) !== hashJsonObject({ version: 1, orgIds })) {
        throw new Error(
          `state migrate hash mismatch for Payments/org-credits.json: file ${hashJsonObject({
            version: 1,
            orgIds,
          })} database ${hashJsonObject({ version: 1, orgIds: have })}`
        );
      }
    } else {
      await writePostgresJsonObject(indexPath, { version: 1, orgIds }, env);
    }
    await chmod(file, 0o444);
  }
  return { path: resolve(file), orgId: null, count, hash };
}

async function migrateAgentSessionsFile(
  file: string,
  home: string,
  env: NodeJS.ProcessEnv,
  dryRun: boolean
): Promise<StateMigrateStoreResult> {
  const raw = await readFile(file, "utf8");
  const body = parseStoreObject(file, raw);
  if ((body.version !== 1 && body.version !== 2) || !Array.isArray(body.sessions)) {
    throw new Error(`corrupt agent session journal: ${file}`);
  }
  const orgId = orgIdFromStatePath(file, home);
  const sessions = body.sessions.filter(
    (session): session is Record<string, unknown> =>
      Boolean(session) && typeof session === "object" && !Array.isArray(session)
  );
  const sessionIds: string[] = [];
  for (const session of sessions) {
    const id = typeof session.id === "string" ? session.id.trim() : "";
    if (!id || !isSafeAgentSessionId(id)) {
      throw new Error(`corrupt agent session journal (invalid session id): ${file}`);
    }
    sessionIds.push(id);
    const plaintext = {
      ...session,
      id,
      queuedCount: Array.isArray(session.queued) ? session.queued.length : 0,
    };
    const stored = encryptAgentSessionThread(plaintext, orgId, env);
    await writeEncryptedRowIfNeeded(
      sessionThreadPath(file, id),
      stored,
      plaintext,
      (row) => decryptAgentSessionThread(row, orgId, env),
      env,
      dryRun
    );
  }
  const indexPlain = agentSessionIndexBody(sessionIds);
  if (!dryRun) {
    const existing = await readPostgresJsonStateRow(file, env);
    if (existing) {
      const have = parseAgentSessionIndex(existing.body);
      if (hashJsonObject(agentSessionIndexBody(have)) !== hashJsonObject(indexPlain)) {
        throw new Error(
          `state migrate hash mismatch for ${canonicalStatePath(file, home)}: session index changed`
        );
      }
    } else {
      await writePostgresJsonObject(file, indexPlain, env);
    }
    await chmod(file, 0o444);
  }
  return {
    path: resolve(file),
    orgId,
    count: sessions.length,
    hash: hashJsonObject({ version: 2, sessions }),
  };
}

export async function migrateJsonStateFromFiles(options?: {
  readonly home?: string;
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<StateMigrateResult> {
  const baseEnv = options?.env ?? process.env;
  if (!stateDatabaseUrl(baseEnv)) {
    throw new Error("state migrate requires CLAWQL_STATE_DATABASE_URL");
  }
  const home = resolve(options?.home?.trim() || resolveStateHome(baseEnv));
  const env: NodeJS.ProcessEnv = { ...baseEnv, CLAWQL_HOME: home };
  const dryRun = Boolean(options?.dryRun);
  const files: string[] = [];
  await walkJsonFiles(home, home, files);
  files.sort();

  // First, so that a conflict further down cannot keep these files locked.
  const repaired: string[] = [];
  for (const file of files) {
    if (!isVaultErasureRecordPath(file) && !wasWronglyMigratedToPostgres(file, home)) continue;
    if (!(await isReadOnly(file))) continue;
    if (!dryRun) await chmod(file, 0o600);
    repaired.push(resolve(file));
  }

  const migrated = new Set<string>();
  for (const file of files) {
    if (isVaultErasureRecordPath(file) || !(await isReadOnly(file))) continue;
    const isStore =
      ["org-credits.json", "agent-sessions.json"].includes(basename(file)) ||
      isPostgresAllowlistedStatePath(file, home);
    if (isStore) migrated.add(file);
  }
  // Read-only files with an empty database mean a new database: copy them again.
  if (migrated.size > 0 && (await listPostgresJsonStatePaths(env)).length === 0) migrated.clear();

  // Pre-flight parse & validate every allowlisted file before writing any row or
  // marking any file read-only so a corrupt file aborts cleanly with zero partial writes.
  if (!dryRun) {
    for (const file of files) {
      if (migrated.has(file)) continue;
      const name = basename(file);
      if (name === "org-credits.json") {
        await migrateOrgCreditsFile(file, home, env, true);
        continue;
      }
      if (name === "agent-sessions.json") {
        await migrateAgentSessionsFile(file, home, env, true);
        continue;
      }
      if (!isPostgresAllowlistedStatePath(file, home)) continue;
      const raw = await readFile(file, "utf8");
      parseStoreObject(file, raw);
    }
  }

  const stores: StateMigrateStoreResult[] = [];
  for (const file of files) {
    const reportPath = resolve(file);
    const name = basename(file);
    if (migrated.has(file)) {
      const body = parseStoreObject(file, await readFile(file, "utf8"));
      stores.push({
        path: reportPath,
        orgId: orgIdFromStatePath(file, home),
        count: countTopLevel(body),
        hash: hashJsonObject(body),
        alreadyMigrated: true,
      });
      continue;
    }
    if (name === "org-credits.json") {
      stores.push(await migrateOrgCreditsFile(file, home, env, dryRun));
      continue;
    }
    if (name === "agent-sessions.json") {
      stores.push(await migrateAgentSessionsFile(file, home, env, dryRun));
      continue;
    }
    if (!isPostgresAllowlistedStatePath(file, home)) {
      stores.push({
        path: reportPath,
        orgId: orgIdFromStatePath(file, home),
        count: 0,
        hash: "",
        skipped: isDiskOnlySecretStatePath(file, home)
          ? "connection secrets stay in Vault or encrypted files"
          : "not on the Postgres allowlist",
      });
      continue;
    }
    const raw = await readFile(file, "utf8");
    const body = parseStoreObject(file, raw);
    const hash = hashJsonObject(body);
    const count = countTopLevel(body);
    const orgId = orgIdFromStatePath(file, home);
    const key = canonicalStatePath(file, home);

    if (!dryRun && isVaultErasureRecordPath(file)) {
      await importVaultErasureRecordFile(file, env);
    } else if (!dryRun) {
      const existing = await readPostgresJsonStateRow(file, env);
      if (existing) {
        const existingHash = hashJsonObject(existing.body);
        if (existingHash !== hash) {
          throw new Error(
            `state migrate hash mismatch for ${key}: file ${hash} database ${existingHash}`
          );
        }
      } else {
        await writePostgresJsonObject(file, body, env);
      }
      const stored = await readPostgresJsonStateRow(file, env);
      if (!stored) {
        throw new Error(`state migrate failed to read back ${key}`);
      }
      const storedHash = hashJsonObject(stored.body);
      if (storedHash !== hash) {
        throw new Error(
          `state migrate hash mismatch for ${key}: file ${hash} database ${storedHash}`
        );
      }
      await chmod(file, 0o444);
    }

    stores.push({ path: reportPath, orgId, count, hash });
  }

  return { dryRun, stores, repaired };
}
