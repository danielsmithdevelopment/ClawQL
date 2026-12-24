/**
 * Copy JSON object stores from `$CLAWQL_HOME` files into `clawql_state`.
 * Safe to run twice. Leaves copied allowlisted files as a read-only copy.
 * Only paths on the Postgres allowlist are copied. Every other JSON file stays
 * on disk and writable.
 */

import { createHash } from "node:crypto";
import { chmod, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  canonicalStatePath,
  isDiskOnlySecretStatePath,
  isPostgresAllowlistedStatePath,
  orgIdFromStatePath,
  readPostgresJsonStateRow,
  resolveStateHome,
  stateDatabaseUrl,
  writePostgresJsonObject,
} from "./postgres-json-state.js";

export type StateMigrateStoreResult = {
  readonly path: string;
  readonly orgId: string | null;
  readonly count: number;
  readonly hash: string;
  readonly skipped?: string;
};

export type StateMigrateResult = {
  readonly dryRun: boolean;
  readonly stores: readonly StateMigrateStoreResult[];
};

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

  const stores: StateMigrateStoreResult[] = [];
  for (const file of files) {
    const reportPath = resolve(file);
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

    if (!dryRun) {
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

  return { dryRun, stores };
}
