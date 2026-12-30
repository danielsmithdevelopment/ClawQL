/**
 * Shared writer and reader for hash-chained audit logs kept as one JSON record
 * per line. Several processes may append to one file: the console and the
 * gateway share the company log.
 *
 * The lock is an SQLite write lock on `<log>.lock`. The kernel holds it for the
 * process and drops it when the process ends, so a killed writer never leaves it
 * behind. `withWxFileLock` is not safe here. It treats a lock as abandoned when its
 * heartbeat is old, so a process that was frozen while holding it can wake up and
 * append from an outdated chain head. With this lock the other writers wait, and
 * fail with an error if the holder stays frozen.
 *
 * The lock file stays empty and must not be deleted while a writer is running.
 */

import { mkdir, open, readFile, rename, writeFile, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

import { HASH_CHAIN_GENESIS } from "../hash-chain/index.js";

/** The newest entry of a chain, or `{ seq: 0, hash: genesis }` for an empty log. */
export type AuditFileHead = { readonly seq: number; readonly hash: string };

export type AuditFileRecord = {
  readonly seq: number;
  readonly prev_hash: string;
  readonly hash: string;
};

export type AuditFileLockOptions = {
  /** How long to wait for another writer before failing (default 10 seconds). */
  readonly timeoutMs?: number;
  /** Gives up. An append that has not started to write is not saved. */
  readonly signal?: AbortSignal;
};

export const DEFAULT_AUDIT_FILE_LOCK_TIMEOUT_MS = 10_000;
const TAIL_CHUNK_BYTES = 64 * 1024;

type LockConnection = { exec(sql: string): void; close(): void };

function openLockConnection(lockPath: string): LockConnection {
  // Not an import: bundlers rewrite `node:sqlite` to a package that does not exist.
  const sqlite = process.getBuiltinModule("node:sqlite") as
    { DatabaseSync: new (path: string) => LockConnection } | undefined;
  if (!sqlite) throw new Error("audit logs kept as files need Node.js 22.13 or later");
  return new sqlite.DatabaseSync(lockPath);
}

function isBusy(cause: unknown): boolean {
  const code = (cause as { errcode?: unknown } | null)?.errcode;
  if (typeof code === "number") return (code & 0xff) === 5;
  return cause instanceof Error && /database is locked|SQLITE_BUSY/i.test(cause.message);
}

/**
 * Run `fn` while no other process or caller holds the lock for `path`. Take no
 * other lock inside `fn`: each writer holding only this one is what rules out a deadlock.
 */
export async function withAuditFileLock<A>(
  path: string,
  fn: () => Promise<A>,
  options: AuditFileLockOptions = {}
): Promise<A> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUDIT_FILE_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  await mkdir(dirname(path), { recursive: true });
  options.signal?.throwIfAborted();
  const lock = openLockConnection(`${path}.lock`);
  try {
    // Nothing is ever written to this database, so keep its journal off the disk.
    lock.exec("PRAGMA busy_timeout = 0");
    for (;;) {
      try {
        lock.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
        break;
      } catch (cause) {
        if (!isBusy(cause)) throw cause;
        if (Date.now() >= deadline) {
          throw new Error(
            `audit log is locked by another writer; gave up after ${timeoutMs} ms: ${path}`,
            { cause }
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1 + Math.random() * 9));
      options.signal?.throwIfAborted();
    }
    return await fn();
  } finally {
    // Closing the connection releases the lock.
    lock.close();
  }
}

/** The record on one line, or null when the line is not a complete sealed record. */
function parseRecord(line: string): AuditFileRecord | null {
  try {
    const value = JSON.parse(line) as Partial<AuditFileRecord> | null;
    return typeof value?.seq === "number" &&
      typeof value.prev_hash === "string" &&
      typeof value.hash === "string"
      ? (value as AuditFileRecord)
      : null;
  } catch {
    return null;
  }
}

export type AuditFileContents = {
  readonly records: readonly AuditFileRecord[];
  /** Positions, counted from 1, of entries that cannot be read, such as a half-written line. */
  readonly unreadable: readonly number[];
};

async function readOnce(path: string): Promise<AuditFileContents & { endsMidLine: boolean }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    text = "";
  }
  const records: AuditFileRecord[] = [];
  const unreadable: number[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (record) records.push(record);
    else unreadable.push(records.length + unreadable.length + 1);
  }
  return { records, unreadable, endsMidLine: text.length > 0 && !text.endsWith("\n") };
}

/** Read a whole log. Entries that cannot be read are listed, never dropped silently. */
export async function readAuditFile(path: string): Promise<AuditFileContents> {
  const seen = await readOnce(path);
  if (!seen.endsMidLine || seen.unreadable.length === 0) return seen;
  // The last line may be an append that is still running. Look again between appends.
  // A log on a read-only disk cannot be locked and has no writer: report what was seen.
  return withAuditFileLock(path, () => readOnce(path)).catch(() => seen);
}

type Tail = {
  readonly head: AuditFileHead;
  /** Records near the end of the file, newest first. */
  readonly recent: readonly AuditFileRecord[];
  /** The file does not end in a newline, so the next record needs one before it. */
  readonly endsMidLine: boolean;
  /** Lines after the newest readable record that cannot be read. */
  readonly unreadable: number;
};

/** Find the newest readable record without reading the whole file. */
export async function readAuditFileTail(path: string): Promise<Tail> {
  const empty = { head: { seq: 0, hash: HASH_CHAIN_GENESIS }, recent: [], unreadable: 0 };
  let file: FileHandle;
  try {
    file = await open(path, "r");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { ...empty, endsMidLine: false };
    throw cause;
  }
  try {
    const { size } = await file.stat();
    let offset = size;
    let bytes = Buffer.alloc(0);
    while (offset > 0) {
      const length = Math.min(Math.max(TAIL_CHUNK_BYTES, bytes.length), offset);
      offset -= length;
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await file.read(chunk, 0, length, offset);
      bytes = Buffer.concat([chunk.subarray(0, bytesRead), bytes]);
      // Bytes before the first newline may be the end of a longer line.
      const start = offset === 0 ? 0 : bytes.indexOf(10) + 1;
      if (offset > 0 && start === 0) continue;
      const lines = bytes
        .subarray(start)
        .toString("utf8")
        .split("\n")
        .filter((line) => line.trim())
        .reverse();
      const newest = lines.findIndex((line) => parseRecord(line) !== null);
      if (newest === -1 && offset > 0) continue;
      const recent = lines.map(parseRecord).filter((record) => record !== null);
      return {
        head: recent[0] ? { seq: recent[0].seq, hash: recent[0].hash } : empty.head,
        recent,
        endsMidLine: bytes.at(-1) !== 10,
        unreadable: newest === -1 ? lines.length : newest,
      };
    }
    return { ...empty, endsMidLine: false };
  } finally {
    await file.close();
  }
}

type SavedHead = { seq: number; last_hash: string };

async function readSavedHead(headPath: string): Promise<SavedHead | null> {
  try {
    const saved = JSON.parse(await readFile(headPath, "utf8")) as Partial<SavedHead> | null;
    return typeof saved?.seq === "number" && typeof saved.last_hash === "string"
      ? { seq: saved.seq, last_hash: saved.last_hash }
      : null;
  } catch {
    return null;
  }
}

async function updateSavedHead(headPath: string, tail: Tail, next: AuditFileHead) {
  const saved = await readSavedHead(headPath);
  const agrees =
    !saved ||
    saved.seq === 0 ||
    tail.recent.some((r) => r.seq === saved.seq && r.hash === saved.last_hash);
  // Keep a head that names an entry the log no longer has: it is the only sign of the loss.
  if (!agrees) return;
  const body = { seq: next.seq, last_hash: next.hash, updated_at: new Date().toISOString() };
  const temporary = `${headPath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, headPath);
}

/**
 * Check a log against the head file that the payments and web logs keep beside it.
 * Returns the saved head when the log no longer holds that entry, or null.
 */
export async function missingSavedHead(
  headPath: string,
  records: readonly AuditFileRecord[]
): Promise<AuditFileHead | null> {
  const saved = await readSavedHead(headPath);
  if (!saved || saved.seq === 0) return null;
  const found = records.some((r) => r.seq === saved.seq && r.hash === saved.last_hash);
  return found ? null : { seq: saved.seq, hash: saved.last_hash };
}

export type AppendAuditFileOptions<T extends AuditFileRecord> = AuditFileLockOptions & {
  readonly path: string;
  /** Build the next record. Called with the lock held; must not wait for anything. */
  readonly seal: (head: AuditFileHead) => T;
  /**
   * Return an already saved record instead of appending. Called with the lock held, so
   * it must read the log with `read`: `readAuditFile` could wait for this same lock.
   */
  readonly findExisting?: (read: () => Promise<AuditFileContents>) => Promise<T | null>;
  readonly fsync?: boolean;
  /** Create the log and its folder readable by their owner only. */
  readonly ownerOnly?: boolean;
  /**
   * Head file to keep up to date for earlier versions, which continue from it.
   * This version always continues from the log itself.
   */
  readonly headPath?: string;
};

/**
 * Append one record after the newest readable one. Existing bytes are never
 * changed: a half-written line keeps its place, and the new record starts on
 * the next line. Rejects when the record could not be saved.
 */
export async function appendToAuditFile<T extends AuditFileRecord>(
  options: AppendAuditFileOptions<T>
): Promise<T> {
  const { path, headPath, ownerOnly } = options;
  await mkdir(dirname(path), { recursive: true, mode: ownerOnly ? 0o700 : undefined });
  return withAuditFileLock(
    path,
    async () => {
      const existing = await options.findExisting?.(() => readOnce(path));
      if (existing) return existing;
      const tail = await readAuditFileTail(path);
      if (tail.unreadable > 0) {
        console.error(
          `[clawql-audit-file] ${path} ends with ${tail.unreadable} line(s) that cannot be read, ` +
            `most likely an interrupted write. They are kept, and the log continues after entry ${tail.head.seq}.`
        );
      }
      // A caller that gave up was told the entry is not saved, so do not save it now.
      options.signal?.throwIfAborted();
      const record = options.seal(tail.head);
      const file = await open(path, "a", ownerOnly ? 0o600 : undefined);
      try {
        // writeFile repeats short writes, so a full disk is an error and not a cut-off entry.
        await file.writeFile(`${tail.endsMidLine ? "\n" : ""}${JSON.stringify(record)}\n`, "utf8");
        if (options.fsync) await file.sync();
      } finally {
        await file.close();
      }
      if (headPath) {
        // The entry is saved. A head file that cannot be updated must not report it as lost.
        await updateSavedHead(headPath, tail, record).catch((cause: unknown) => {
          console.error(`[clawql-audit-file] could not update ${headPath}: ${String(cause)}`);
        });
      }
      return record;
    },
    options
  );
}
