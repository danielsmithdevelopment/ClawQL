/**
 * Atomic JSON object file IO.
 *
 * Write: temp file → fsync → rename → fsync directory (same filesystem).
 * Read: `null` only on ENOENT; parse / type errors throw (fail closed).
 *
 * When `CLAWQL_STATE_DATABASE_URL` is set, an allowlisted path inside
 * `$CLAWQL_HOME` is a Postgres row instead of a file. Without that URL,
 * nothing changes.
 */

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { access, mkdir, readFile, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  deletePostgresJsonObject,
  readPostgresJsonObject,
  shouldUsePostgresJsonState,
  takePostgresJsonObject,
  updatePostgresJsonObject,
  writePostgresJsonObject,
} from "./postgres-json-state.js";
import { withWxFileLock } from "./wx-file-lock.js";

let jsonObjectFileReads = 0;

/** Test-only: count of `readJsonObjectFile` calls since the last reset. */
export function jsonObjectFileReadCountForTests(): number {
  return jsonObjectFileReads;
}

/** Test-only: reset the `readJsonObjectFile` counter. */
export function resetJsonObjectFileReadCountForTests(): void {
  jsonObjectFileReads = 0;
}

export async function readJsonObjectFile(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, unknown> | null> {
  jsonObjectFileReads += 1;
  if (shouldUsePostgresJsonState(path, env)) {
    return readPostgresJsonObject(path, env);
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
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

function fsyncDirBestEffort(dir: string): void {
  try {
    const dirFd = openSync(dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    /* directory fsync is not supported on every platform */
  }
}

export type WriteJsonObjectFileAtomicOptions = {
  /** File mode for the temp file (honored by rename on POSIX). Default `0o600`. */
  readonly mode?: number;
  /** Optional environment override for Postgres state routing. */
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * Atomically replace `path` with pretty-printed JSON + trailing newline.
 * Temp → fsync file → rename → fsync parent dir so the rename is durable.
 */
export async function writeJsonObjectFileAtomic(
  path: string,
  value: unknown,
  options?: WriteJsonObjectFileAtomicOptions,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  const effectiveEnv = env ?? options?.env ?? process.env;
  if (shouldUsePostgresJsonState(path, effectiveEnv)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`corrupt JSON object file (expected object): ${path}`);
    }
    await writePostgresJsonObject(path, value as Record<string, unknown>, effectiveEnv);
    return;
  }
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const mode = options?.mode ?? 0o600;
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, body, undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
    fsyncDirBestEffort(dir);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export type UpdateJsonObjectChange = (
  current: Record<string, unknown> | null
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/**
 * Read, change, and write one JSON object file under a single exclusive lock.
 * Missing files are passed to `change` as `null`. Corrupt files still throw.
 */
export async function updateJsonObject(
  path: string,
  change: UpdateJsonObjectChange,
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, unknown>> {
  // `process.env` is mutable. Decide the store from the values present now.
  const storeEnv = { ...env };
  if (shouldUsePostgresJsonState(path, storeEnv)) {
    return updatePostgresJsonObject(path, async (current) => change(current), storeEnv);
  }
  return withWxFileLock(path, async () => {
    const current = await readJsonObjectFile(path, storeEnv);
    const next = await change(current);
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      throw new Error(`updateJsonObject change must return an object: ${path}`);
    }
    await writeJsonObjectFileAtomic(path, next, { env: storeEnv });
    return next;
  });
}

/**
 * Remove one JSON object file (or Postgres state row when enabled).
 * Returns `true` if a file/row existed and was removed, `false` if already absent.
 */
export async function deleteJsonObjectFile(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (shouldUsePostgresJsonState(path, env)) {
    return deletePostgresJsonObject(path, env);
  }
  try {
    await unlink(path);
    return true;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw e;
  }
}

/**
 * Atomically read and remove one JSON object file (or Postgres state row when enabled).
 * Returns `null` when missing.
 */
export async function takeJsonObjectFile(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, unknown> | null> {
  if (shouldUsePostgresJsonState(path, env)) {
    return takePostgresJsonObject(path, env);
  }
  try {
    await access(path);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
  return withWxFileLock(path, async () => {
    const current = await readJsonObjectFile(path, env);
    if (!current) return null;
    await deleteJsonObjectFile(path, env);
    return current;
  });
}
