/**
 * Copy JSON object stores from `$CLAWQL_HOME` files into `clawql_state`.
 * Safe to run twice. Leaves the original files as a read-only copy.
 * Connection-secret files, step-up TOTP files, payments.json, push-devices.json, agent-chat-automations.json, sources.json, pending-sources JSON, subscriptions.json, pending-actions JSON, pending-executions JSON, approve-challenges JSON, agent-checkpoints JSON, density-bags JSON, agent-sessions.json, money-requests.json, repositories.json, acp-agents.json, org-credits.json, and path-map.json stay on disk and are never written to the table.
 */

import { createHash } from "node:crypto";
import { chmod, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  canonicalStatePath,
  isDiskOnlySecretStatePath,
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

function isSecretStorePath(home: string, file: string): boolean {
  return isDiskOnlySecretStatePath(file, home);
}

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
  const env = options?.env ?? process.env;
  if (!stateDatabaseUrl(env)) {
    throw new Error("state migrate requires CLAWQL_STATE_DATABASE_URL");
  }
  const home = resolve(options?.home?.trim() || resolveStateHome(env));
  const dryRun = Boolean(options?.dryRun);
  const files: string[] = [];
  await walkJsonFiles(home, home, files);
  files.sort();

  const stores: StateMigrateStoreResult[] = [];
  for (const file of files) {
    if (isSecretStorePath(home, file)) {
      stores.push({
        path: canonicalStatePath(file),
        orgId: orgIdFromStatePath(file, home),
        count: 0,
        hash: "",
        skipped: "connection secrets stay in Vault or encrypted files",
      });
      continue;
    }
    const raw = await readFile(file, "utf8");
    const body = parseStoreObject(file, raw);
    const hash = hashJsonObject(body);
    const count = countTopLevel(body);
    const orgId = orgIdFromStatePath(file, home);
    const path = canonicalStatePath(file);

    if (!dryRun) {
      const existing = await readPostgresJsonStateRow(path, env);
      if (existing) {
        const existingHash = hashJsonObject(existing.body);
        if (existingHash !== hash) {
          throw new Error(
            `state migrate hash mismatch for ${path}: file ${hash} database ${existingHash}`
          );
        }
      } else {
        await writePostgresJsonObject(path, body, env);
      }
      const stored = await readPostgresJsonStateRow(path, env);
      if (!stored) {
        throw new Error(`state migrate failed to read back ${path}`);
      }
      const storedHash = hashJsonObject(stored.body);
      if (storedHash !== hash) {
        throw new Error(
          `state migrate hash mismatch for ${path}: file ${hash} database ${storedHash}`
        );
      }
      await chmod(file, 0o444);
    }

    stores.push({ path, orgId, count, hash });
  }

  return { dryRun, stores };
}
