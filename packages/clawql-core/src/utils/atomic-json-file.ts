/**
 * Atomic JSON object file IO.
 *
 * Write: temp file → fsync → rename over the destination (same filesystem).
 * Read: `null` only on ENOENT; parse / type errors throw (fail closed).
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export async function readJsonObjectFile(path: string): Promise<Record<string, unknown> | null> {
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

/**
 * Atomically replace `path` with pretty-printed JSON + trailing newline.
 * Uses sync fsync/rename so a crash mid-write cannot leave a truncated target.
 */
export async function writeJsonObjectFileAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = join(
    dirname(path),
    `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`
  );
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, body, undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Ensure parent dir entry is durable on platforms that support it.
    try {
      mkdirSync(dirname(path), { recursive: true });
      const dirFd = openSync(dirname(path), "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      /* directory fsync unsupported on some platforms */
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}
