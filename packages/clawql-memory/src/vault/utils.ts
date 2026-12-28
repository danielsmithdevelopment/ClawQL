/**
 * Safe read/write under an Obsidian vault root with cooperative write locking.
 * When crypto-shredding is enabled, Memory notes are encrypted at rest (git-safe).
 *
 * Domain APIs are Effect-primary; thin Promise façades remain for ingest/erase edges.
 */

import { constants } from "node:fs";
import { open, mkdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { uniqueAtomicTmpPath } from "../fs/unique-atomic-tmp.js";
import { Duration, Effect, Exit } from "effect";
import {
  extractNoteIdFromEnvelope,
  isEncryptedVaultEnvelope,
  maybeDecryptVaultReadEffect,
  maybeEncryptForVaultWriteEffect,
} from "../crypto/shred.js";
import {
  assertVaultWriteAllowedEffect,
  PolicyVaultWriteRefusedError,
} from "./policy-protected-paths.js";

/** Identity of a regular file as seen by a prior realpath + stat guard. */
export type VaultFileIdentity = {
  readonly ino: number | bigint;
  readonly dev: number | bigint;
};

/**
 * Open a path with O_NOFOLLOW, optionally confirm ino/dev, read UTF-8 from the fd.
 *
 * On Linux/macOS, `O_NOFOLLOW` refuses opening a symlink. On Windows,
 * `constants.O_NOFOLLOW` is `undefined`, so we OR with `0` and the flag is a
 * no-op — identity (ino/dev) is then the only TOCTOU check when provided.
 */
async function readUtf8NoFollowVerified(
  absolutePath: string,
  expected?: VaultFileIdentity
): Promise<string> {
  // Windows: O_NOFOLLOW is undefined → 0; identity check is the remaining guard.
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | noFollow);
  } catch (e: unknown) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code === "ELOOP") {
      throw new Error(`Vault read refused: path is a symlink (O_NOFOLLOW): ${absolutePath}`, {
        cause: e,
      });
    }
    throw e instanceof Error ? e : new Error(String(e), { cause: e });
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Vault path is not a regular file: ${absolutePath}`);
    }
    if (expected && (st.ino !== expected.ino || st.dev !== expected.dev)) {
      throw new Error(
        `Vault read refused: file identity changed since guard (TOCTOU): ${absolutePath}`
      );
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export const VAULT_WRITE_LOCK_NAME = ".clawql-vault-write.lock";
const DEFAULT_LOCK_POLL_MS = 50;
export const DEFAULT_VAULT_LOCK_STALE_MS = 15_000;
export const DEFAULT_VAULT_LOCK_TIMEOUT_MS = 25_000;
const TIMEOUT_BUFFER_ABOVE_STALE_MS = 10_000;
const EMPTY_LOCK_GRACE_MS = 500;
const RECLAIM_LOCK_STALE_MS = 5_000;

export type VaultWriteLockOptions = {
  /** Maximum time to wait for lock acquisition (default 25s, strictly > staleMs). */
  readonly timeoutMs?: number;
  /** Age after which a lock without a fresh heartbeat is dead regardless of PID (default 15s). */
  readonly staleMs?: number;
  /** Retry interval while waiting for lock acquisition (default 50ms). */
  readonly pollMs?: number;
  /**
   * When true, reclaim solely by heartbeat mtime age (multi-host shared volume).
   * When false (default), also reclaim immediately if the same-host PID is dead.
   */
  readonly crossHost?: boolean;
  /** Test-only hook invoked after `open(lockPath, "wx")` and before writing holder metadata. */
  readonly onAfterCreateBeforeWriteForTests?: () => void | Promise<void>;
};

type OwnedVaultLock = {
  readonly fh: Awaited<ReturnType<typeof open>>;
  readonly ino: number | bigint;
  readonly dev: number | bigint;
};

function envNonNegativeMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function truthyEnv(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    // ESRCH = gone; EPERM (and others) = still alive under another user.
    return (e as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function parseLockMeta(raw: string): { pid: number; host: string | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { pid?: unknown; host?: unknown };
      const pid = typeof parsed.pid === "number" ? parsed.pid : Number(parsed.pid);
      const host =
        typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : null;
      if (Number.isInteger(pid) && pid > 0) return { pid, host };
    } catch {
      return null;
    }
    return null;
  }
  const pid = Number(trimmed.split(/\s+/)[0] ?? "");
  return Number.isInteger(pid) && pid > 0 ? { pid, host: null } : null;
}

async function isVaultLockStale(
  lockPath: string,
  st: { readonly mtimeMs: number },
  opts: { readonly staleMs: number; readonly crossHost: boolean }
): Promise<boolean> {
  const ageMs = Date.now() - st.mtimeMs;
  // Heartbeat mtime expiry always wins regardless of PID/hostname (handles PID 1 container restarts).
  if (ageMs >= opts.staleMs) return true;

  let raw = "";
  try {
    raw = await readFile(lockPath, "utf8");
  } catch {
    /* unreadable -> treat via empty-lock grace below */
  }
  const meta = parseLockMeta(raw);
  if (!meta) {
    return ageMs >= Math.min(opts.staleMs, EMPTY_LOCK_GRACE_MS);
  }
  if (!opts.crossHost && (!meta.host || meta.host === hostname())) {
    return !pidAlive(meta.pid);
  }
  return false;
}

async function stampOwnedVaultLock(
  lockPath: string,
  fh: Awaited<ReturnType<typeof open>>,
  onAfterCreateBeforeWriteForTests?: () => void | Promise<void>
): Promise<OwnedVaultLock | null> {
  const preSt = await fh.stat().catch(() => null);
  let fdSt: { readonly ino: number | bigint; readonly dev: number | bigint } | null = preSt
    ? { ino: preSt.ino, dev: preSt.dev }
    : null;
  try {
    if (onAfterCreateBeforeWriteForTests) {
      await onAfterCreateBeforeWriteForTests();
    }
    await fh.writeFile(
      `${JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: Date.now() })}\n`,
      "utf8"
    );
    const st = await fh.stat();
    fdSt = { ino: st.ino, dev: st.dev };
  } catch (err) {
    await fh.close().catch(() => undefined);
    try {
      if (fdSt) {
        const cur = await stat(lockPath);
        if (cur.ino === fdSt.ino && cur.dev === fdSt.dev) {
          await unlink(lockPath);
        }
      }
    } catch {
      /* ignore */
    }
    throw err;
  }

  // Verify the lock path on disk still refers to our own inode/device. If we stalled
  // between create and write while another server reclaimed the empty lock, back off
  // without touching the winner's lock and let the caller retry cleanly.
  let pathSt: { readonly ino: number | bigint; readonly dev: number | bigint };
  try {
    pathSt = await stat(lockPath);
  } catch {
    await fh.close().catch(() => undefined);
    return null;
  }
  if (pathSt.ino !== fdSt.ino || pathSt.dev !== fdSt.dev) {
    await fh.close().catch(() => undefined);
    return null;
  }
  return { fh, ino: fdSt.ino, dev: fdSt.dev };
}

async function tryCleanAbandonedVaultReclaimLock(
  reclaimPath: string,
  staleMs: number
): Promise<void> {
  try {
    const st = await stat(reclaimPath);
    const threshold = Math.max(50, Math.min(RECLAIM_LOCK_STALE_MS, Math.max(staleMs, 50)));
    const ageMs = Date.now() - st.mtimeMs;
    let stale = ageMs >= threshold;
    if (!stale) {
      let raw = "";
      try {
        raw = await readFile(reclaimPath, "utf8");
      } catch {
        /* ignore */
      }
      const meta = parseLockMeta(raw);
      if (meta && (!meta.host || meta.host === hostname()) && !pidAlive(meta.pid)) {
        stale = true;
      }
    }
    if (!stale) return;
    const st2 = await stat(reclaimPath);
    if (st2.ino !== st.ino || st2.mtimeMs !== st.mtimeMs) return;
    await unlink(reclaimPath);
  } catch {
    /* ENOENT or race */
  }
}

/**
 * Atomically reclaim a stale `.clawql-vault-write.lock` and immediately claim
 * the replacement lock while holding an exclusive `.clawql-vault-write.lock.reclaim.lock`
 * (`O_EXCL`), so two racing waiters can never unlink each other's new lock.
 */
async function tryAtomicReclaimAndAcquireVaultLock(
  lockPath: string,
  opts: {
    readonly staleMs: number;
    readonly crossHost: boolean;
    readonly onAfterCreateBeforeWriteForTests?: () => void | Promise<void>;
  }
): Promise<OwnedVaultLock | null> {
  try {
    const preSt = await stat(lockPath);
    if (!(await isVaultLockStale(lockPath, preSt, opts))) return null;
  } catch {
    return null;
  }

  const reclaimPath = `${lockPath}.reclaim.lock`;
  let reclaimFh: Awaited<ReturnType<typeof open>>;
  try {
    reclaimFh = await open(reclaimPath, "wx");
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") {
      await tryCleanAbandonedVaultReclaimLock(reclaimPath, opts.staleMs);
    }
    return null;
  }

  let reclaimOwned: { ino: number | bigint; dev: number | bigint } | null = null;
  try {
    await reclaimFh.writeFile(
      `${JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: Date.now() })}\n`,
      "utf8"
    );
    const rst = await reclaimFh.stat();
    reclaimOwned = { ino: rst.ino, dev: rst.dev };

    let needUnlink = false;
    try {
      const curSt = await stat(lockPath);
      if (!(await isVaultLockStale(lockPath, curSt, opts))) {
        return null;
      }
      needUnlink = true;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }

    if (needUnlink) {
      try {
        await unlink(lockPath);
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
      }
    }

    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(lockPath, "wx");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return null;
      throw e;
    }
    return await stampOwnedVaultLock(lockPath, fh, opts.onAfterCreateBeforeWriteForTests);
  } finally {
    await reclaimFh.close().catch(() => undefined);
    try {
      if (reclaimOwned) {
        const cur = await stat(reclaimPath);
        if (cur.ino === reclaimOwned.ino && cur.dev === reclaimOwned.dev) {
          await unlink(reclaimPath);
        }
      } else {
        await unlink(reclaimPath);
      }
    } catch {
      /* ignore */
    }
  }
}

function assertInsideVault(vaultRoot: string, absolutePath: string): void {
  const root = resolve(vaultRoot);
  const target = resolve(absolutePath);
  if (target === root) {
    return;
  }
  const rel = relative(root, target);
  if (rel.startsWith("..") || rel === "..") {
    throw new Error(`Path escapes vault root: ${absolutePath}`);
  }
}

/**
 * Resolve a path relative to the vault root; rejects `..` segments.
 */
export function resolveVaultPath(vaultRoot: string, relativePath: string): string {
  const root = resolve(vaultRoot);
  const cleaned = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some((p) => p === "..")) {
    throw new Error(`Invalid vault relative path: ${relativePath}`);
  }
  const full = resolve(root, cleaned);
  assertInsideVault(root, full);
  return full;
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function fromPromise<A>(tryFn: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({ try: tryFn, catch: asError });
}

/**
 * Exclusive cooperative lock for vault writes with atomic stale-lock takeover — Effect primary.
 *
 * Writes `{ pid, host, acquiredAt }` into `.clawql-vault-write.lock` and refreshes
 * mtime while held so live saves are never stolen, while any lock whose heartbeat
 * exceeds `staleMs` (regardless of PID/host, including container restarts with PID 1)
 * is atomically reclaimed without racing peers.
 */
export function withVaultWriteLockEffect<A, E>(
  vaultRoot: string,
  fn: () => Effect.Effect<A, E>,
  options?: VaultWriteLockOptions
): Effect.Effect<A, E | Error> {
  return Effect.gen(function* () {
    const lockPath = resolveVaultPath(vaultRoot, VAULT_WRITE_LOCK_NAME);
    const staleMs =
      options?.staleMs ??
      envNonNegativeMs(process.env.CLAWQL_VAULT_LOCK_STALE_MS, DEFAULT_VAULT_LOCK_STALE_MS);
    const envTimeoutMs = envNonNegativeMs(
      process.env.CLAWQL_VAULT_LOCK_TIMEOUT_MS,
      DEFAULT_VAULT_LOCK_TIMEOUT_MS
    );
    // Default wait budget must exceed staleMs so a waiter can outlive and reclaim a crashed lock.
    const timeoutMs =
      options?.timeoutMs ?? Math.max(envTimeoutMs, staleMs + TIMEOUT_BUFFER_ABOVE_STALE_MS);
    const pollMs = options?.pollMs ?? DEFAULT_LOCK_POLL_MS;
    const crossHost = options?.crossHost ?? truthyEnv(process.env.CLAWQL_VAULT_LOCK_CROSS_HOST);

    yield* fromPromise(() => mkdir(dirname(lockPath), { recursive: true }).then(() => undefined));

    const started = Date.now();
    let owned: OwnedVaultLock;
    for (;;) {
      const openExit = yield* Effect.exit(fromPromise(() => open(lockPath, "wx")));
      if (Exit.isSuccess(openExit)) {
        const stamped = yield* fromPromise(() =>
          stampOwnedVaultLock(lockPath, openExit.value, options?.onAfterCreateBeforeWriteForTests)
        );
        if (stamped) {
          owned = stamped;
          break;
        }
        if (Date.now() - started >= timeoutMs) {
          return yield* Effect.fail(
            new Error(`Vault write lock timeout after ${timeoutMs}ms: ${lockPath}`)
          );
        }
        yield* Effect.sleep(Duration.millis(pollMs));
        continue;
      }
      const err = openExit.cause;
      const errCode = (() => {
        const msg = String(err);
        if (msg.includes("EEXIST")) return "EEXIST";
        return "";
      })();
      if (errCode !== "EEXIST") {
        // Re-check by attempting to stat: if the lock doesn't exist, surface the real FS error.
        const statExit = yield* Effect.exit(fromPromise(() => stat(lockPath)));
        if (Exit.isFailure(statExit)) {
          return yield* Effect.fail(
            new Error(`Failed to open vault write lock ${lockPath}: ${err}`)
          );
        }
      }
      const reclaimed = yield* fromPromise(() =>
        tryAtomicReclaimAndAcquireVaultLock(lockPath, {
          staleMs,
          crossHost,
          onAfterCreateBeforeWriteForTests: options?.onAfterCreateBeforeWriteForTests,
        })
      );
      if (reclaimed) {
        owned = reclaimed;
        break;
      }
      if (Date.now() - started >= timeoutMs) {
        return yield* Effect.fail(
          new Error(`Vault write lock timeout after ${timeoutMs}ms: ${lockPath}`)
        );
      }
      yield* Effect.sleep(Duration.millis(pollMs));
    }

    const heartbeatMs = Math.max(25, Math.floor(staleMs / 3));
    const heartbeat = setInterval(() => {
      void (async () => {
        try {
          const cur = await stat(lockPath);
          if (cur.ino !== owned.ino || cur.dev !== owned.dev) return;
          const now = new Date();
          await utimes(lockPath, now, now);
        } catch {
          /* ignore */
        }
      })();
    }, heartbeatMs);
    heartbeat.unref?.();

    return yield* Effect.ensuring(
      fn(),
      fromPromise(async () => {
        clearInterval(heartbeat);
        await owned.fh.close().catch(() => undefined);
        try {
          const cur = await stat(lockPath);
          if (cur.ino === owned.ino && cur.dev === owned.dev) {
            await unlink(lockPath);
          }
        } catch {
          /* ignore */
        }
      }).pipe(Effect.ignore)
    );
  });
}

/**
 * Promise façade — `fn` may remain Promise-based for erase host edge under lock.
 */
export async function withVaultWriteLock<T>(
  vaultRoot: string,
  fn: () => Promise<T>,
  options?: VaultWriteLockOptions
): Promise<T> {
  return Effect.runPromise(withVaultWriteLockEffect(vaultRoot, () => fromPromise(fn), options));
}

/** Read vault file as UTF-8; decrypts crypto-shred envelopes when the note key exists. */
export function readVaultTextFileEffect(
  vaultRoot: string,
  relativePath: string
): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const p = resolveVaultPath(vaultRoot, relativePath);
    const raw = yield* fromPromise(() => readFile(p, "utf8"));
    return yield* maybeDecryptVaultReadEffect(vaultRoot, raw);
  });
}

/**
 * Read a realpath-checked absolute file under the vault (audit U2 + P6 TOCTOU).
 * Callers must pass `absolutePath` and file identity from {@link assertSafeVaultMemoryRead}.
 * Opens with `O_NOFOLLOW` (no-op on Windows where the constant is missing) and
 * always re-checks ino/dev before reading from that fd.
 */
export function readVaultTextFileAtAbsoluteEffect(
  vaultRoot: string,
  absolutePath: string,
  identity: VaultFileIdentity
): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    assertInsideVault(vaultRoot, absolutePath);
    const raw = yield* fromPromise(() => readUtf8NoFollowVerified(absolutePath, identity));
    return yield* maybeDecryptVaultReadEffect(vaultRoot, raw);
  });
}

/** Promise façade. */
export async function readVaultTextFile(vaultRoot: string, relativePath: string): Promise<string> {
  return Effect.runPromise(readVaultTextFileEffect(vaultRoot, relativePath));
}

/** Promise façade for realpath-checked absolute reads (identity required). */
export async function readVaultTextFileAtAbsolute(
  vaultRoot: string,
  absolutePath: string,
  identity: VaultFileIdentity
): Promise<string> {
  return Effect.runPromise(readVaultTextFileAtAbsoluteEffect(vaultRoot, absolutePath, identity));
}

/**
 * Raw bytes as stored on disk (ciphertext when crypto-shredding). Used by erase
 * probes that must inspect git history / R2 mirrors without decrypting.
 * Opens with `O_NOFOLLOW` so a symlinked note cannot redirect the probe.
 */
export function readVaultFileRawEffect(
  vaultRoot: string,
  relativePath: string
): Effect.Effect<string, Error> {
  return fromPromise(() => {
    const p = resolveVaultPath(vaultRoot, relativePath);
    return readUtf8NoFollowVerified(p);
  });
}

/** Promise façade. */
export async function readVaultFileRaw(vaultRoot: string, relativePath: string): Promise<string> {
  return Effect.runPromise(readVaultFileRawEffect(vaultRoot, relativePath));
}

/** Write UTF-8 text; creates parent directories; atomic rename over the final path. */
export function writeVaultTextFileAtomicEffect(
  vaultRoot: string,
  relativePath: string,
  content: string
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    // C19: shared choke point — ingest / edit / import all go through here.
    // Pass vaultRoot so CC3/BB4 can realpath symlink aliases before the denylist.
    const policy = yield* assertVaultWriteAllowedEffect({
      path: relativePath,
      content,
      vaultRoot,
    });
    if (policy.protected) {
      return yield* Effect.fail(new PolicyVaultWriteRefusedError(policy));
    }

    const p = resolveVaultPath(vaultRoot, relativePath);
    yield* fromPromise(() => mkdir(dirname(p), { recursive: true }).then(() => undefined));
    let priorNoteId: string | undefined;
    const priorExit = yield* Effect.exit(fromPromise(() => readFile(p, "utf8")));
    if (Exit.isSuccess(priorExit) && isEncryptedVaultEnvelope(priorExit.value)) {
      priorNoteId = extractNoteIdFromEnvelope(priorExit.value);
    }
    const finalContent = yield* maybeEncryptForVaultWriteEffect(vaultRoot, relativePath, content, {
      noteId: priorNoteId,
    });
    const tmp = uniqueAtomicTmpPath(p);
    yield* fromPromise(() => writeFile(tmp, finalContent, "utf8"));
    yield* fromPromise(() => rename(tmp, p));
  });
}

/** Promise façade. */
export async function writeVaultTextFileAtomic(
  vaultRoot: string,
  relativePath: string,
  content: string
): Promise<void> {
  return Effect.runPromise(writeVaultTextFileAtomicEffect(vaultRoot, relativePath, content));
}
