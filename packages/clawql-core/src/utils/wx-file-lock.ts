/**
 * Exclusive file lock via `path.lock` + `wx`.
 *
 * Live holders write `{ pid, host, acquiredAt }` and refresh lock mtime via an
 * active heartbeat (`staleMs / 3`). Any lock whose heartbeat mtime is older
 * than `staleMs` is treated as dead regardless of PID or hostname (preventing
 * container-restart deadlocks when the new pod reuses the same hostname + PID 1).
 * Same-host locks with a dead PID are also reclaimed immediately.
 *
 * Stale takeover is serialized through an exclusive `path.lock.reclaim.lock`
 * (`O_EXCL`) that re-checks staleness, unlinks the stale lock, and immediately
 * acquires and stamps the replacement lock before releasing the reclaim mutex,
 * so two racing waiters can never unlink each other's newly acquired lock.
 *
 * Only `open(..., "wx")` is treated as lock contention (`EEXIST`). Errors from
 * the critical section propagate unchanged.
 */

import { mkdir, open, readdir, readFile, stat, unlink, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export type WxFileLockOptions = {
  /** Maximum time to wait for lock acquisition (default 25s, strictly > staleMs). */
  readonly timeoutMs?: number;
  /** Age after which a lock without a fresh heartbeat is dead regardless of PID (default 15s). */
  readonly staleMs?: number;
  /**
   * When true, reclaim solely by heartbeat mtime age (shared NFS / multi-host home).
   * When false (default), also reclaim immediately if the same-host PID is dead.
   */
  readonly crossHost?: boolean;
  readonly label?: string;
  /** Sweep `.*.tmp-*` siblings older than this many ms (default 1 day). Set 0 to skip. */
  readonly tempSweepOlderThanMs?: number;
  /** Test-only hook invoked after `open(lockPath, "wx")` and before writing holder metadata. */
  readonly onAfterCreateBeforeWriteForTests?: () => void | Promise<void>;
};

export const DEFAULT_WX_LOCK_STALE_MS = 15_000;
export const DEFAULT_WX_LOCK_TIMEOUT_MS = 25_000;
const TIMEOUT_BUFFER_ABOVE_STALE_MS = 10_000;
const EMPTY_LOCK_GRACE_MS = 500;
const RECLAIM_LOCK_STALE_MS = 5_000;
const DEFAULT_TEMP_SWEEP_MS = 24 * 60 * 60 * 1000;
const TMP_NAME_RE = /^\..+\.tmp-\d+-[a-f0-9]+$/i;

type OwnedLock = {
  readonly fh: Awaited<ReturnType<typeof open>>;
  readonly ino: number | bigint;
  readonly dev: number | bigint;
};

function envNonNegativeMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function truthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const n = value.trim().toLowerCase();
  return n === "1" || n === "true" || n === "yes" || n === "on";
}

function resolveCrossHost(opts: WxFileLockOptions | undefined): boolean {
  if (opts?.crossHost !== undefined) return opts.crossHost;
  return truthyEnv(process.env.CLAWQL_WX_LOCK_CROSS_HOST);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    // ESRCH = gone; EPERM (and others) = still present / not reclaimable.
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

async function isLockStale(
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

async function stampOwnedLock(
  lockPath: string,
  fh: Awaited<ReturnType<typeof open>>,
  onAfterCreateBeforeWriteForTests?: () => void | Promise<void>
): Promise<OwnedLock | null> {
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

async function tryCleanAbandonedReclaimLock(reclaimPath: string, staleMs: number): Promise<void> {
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
 * Atomically reclaim a stale `lockPath` and immediately claim the replacement
 * lock while holding an exclusive `${lockPath}.reclaim.lock` (`O_EXCL`).
 * Returns the newly owned lock handle when reclaimed and acquired, or `null`
 * if the lock is live or another waiter won the race.
 */
async function tryAtomicReclaimAndAcquire(
  lockPath: string,
  opts: {
    readonly staleMs: number;
    readonly crossHost: boolean;
    readonly onAfterCreateBeforeWriteForTests?: () => void | Promise<void>;
  }
): Promise<OwnedLock | null> {
  // Fast pre-check so live contention does not touch reclaim.lock.
  try {
    const preSt = await stat(lockPath);
    if (!(await isLockStale(lockPath, preSt, opts))) return null;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return null;
  }

  const reclaimPath = `${lockPath}.reclaim.lock`;
  let reclaimFh: Awaited<ReturnType<typeof open>>;
  try {
    reclaimFh = await open(reclaimPath, "wx");
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") {
      await tryCleanAbandonedReclaimLock(reclaimPath, opts.staleMs);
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

    // Re-check staleness inside the exclusive reclaim lock before touching lockPath.
    let needUnlink = false;
    try {
      const curSt = await stat(lockPath);
      if (!(await isLockStale(lockPath, curSt, opts))) {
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

    // Immediately acquire and stamp the replacement lock before releasing reclaim.lock.
    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(lockPath, "wx");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return null;
      throw e;
    }
    return await stampOwnedLock(lockPath, fh, opts.onAfterCreateBeforeWriteForTests);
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

/** Best-effort: remove orphaned atomic-write temp files older than the threshold. */
async function sweepStaleTempFiles(dir: string, olderThanMs: number): Promise<void> {
  if (olderThanMs <= 0) return;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!TMP_NAME_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      const st = await stat(full);
      if (now - st.mtimeMs < olderThanMs) continue;
      await unlink(full);
    } catch {
      /* ignore races */
    }
  }
}

/**
 * Run `fn` while holding an exclusive `path.lock`.
 * Creates the parent directory if needed.
 */
export async function withWxFileLock<A>(
  path: string,
  fn: () => Promise<A>,
  opts?: WxFileLockOptions
): Promise<A> {
  const lockPath = `${path}.lock`;
  const staleMs =
    opts?.staleMs ??
    envNonNegativeMs(process.env.CLAWQL_WX_LOCK_STALE_MS, DEFAULT_WX_LOCK_STALE_MS);
  const envTimeoutMs = envNonNegativeMs(
    process.env.CLAWQL_WX_LOCK_TIMEOUT_MS,
    DEFAULT_WX_LOCK_TIMEOUT_MS
  );
  // Default wait budget must exceed staleMs so a waiter can outlive and reclaim a crashed lock.
  const timeoutMs =
    opts?.timeoutMs ?? Math.max(envTimeoutMs, staleMs + TIMEOUT_BUFFER_ABOVE_STALE_MS);
  const crossHost = resolveCrossHost(opts);
  const label = opts?.label ?? path;
  const tempSweepOlderThanMs = opts?.tempSweepOlderThanMs ?? DEFAULT_TEMP_SWEEP_MS;
  const dir = dirname(lockPath);
  await mkdir(dir, { recursive: true });

  const started = Date.now();
  let owned: OwnedLock;
  for (;;) {
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(lockPath, "wx");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      const reclaimed = await tryAtomicReclaimAndAcquire(lockPath, {
        staleMs,
        crossHost,
        onAfterCreateBeforeWriteForTests: opts?.onAfterCreateBeforeWriteForTests,
      });
      if (reclaimed) {
        owned = reclaimed;
        break;
      }
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`file lock timeout: ${label}`, { cause: e });
      }
      await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 18)));
      continue;
    }
    const stamped = await stampOwnedLock(lockPath, fh, opts?.onAfterCreateBeforeWriteForTests);
    if (stamped) {
      owned = stamped;
      break;
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`file lock timeout: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 18)));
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

  try {
    await sweepStaleTempFiles(dir, tempSweepOlderThanMs);
    return await fn();
  } finally {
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
  }
}
