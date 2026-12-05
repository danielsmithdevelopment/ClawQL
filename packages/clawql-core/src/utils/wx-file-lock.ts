/**
 * Exclusive file lock via `path.lock` + `wx`.
 *
 * Stale recovery: if the lock file is older than `staleMs` and (same-host) the
 * recorded pid is dead, unlink and retry — but only when a second `stat` still
 * shows the same inode and mtime (so two waiters cannot both reclaim one lock
 * and then steal each other's live lock). Cross-host shared homes reclaim by
 * age alone (`crossHost: true` or `CLAWQL_WX_LOCK_CROSS_HOST=1`).
 *
 * Only `open(..., "wx")` is treated as lock contention (`EEXIST`). Errors from
 * the critical section propagate unchanged.
 */

import { mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export type WxFileLockOptions = {
  readonly timeoutMs?: number;
  /** Age after which a held lock may be considered stale (default 30s). */
  readonly staleMs?: number;
  /**
   * When true, reclaim solely by age (shared NFS / multi-host home).
   * When false (default), also require the recorded pid to be dead on this host.
   */
  readonly crossHost?: boolean;
  readonly label?: string;
  /** Sweep `.*.tmp-*` siblings older than this many ms (default 1 day). Set 0 to skip. */
  readonly tempSweepOlderThanMs?: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 30_000;
const DEFAULT_TEMP_SWEEP_MS = 24 * 60 * 60 * 1000;
const TMP_NAME_RE = /^\..+\.tmp-\d+-[a-f0-9]+$/i;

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

async function tryReclaimStaleLock(
  lockPath: string,
  opts: WxFileLockOptions | undefined
): Promise<boolean> {
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS;
  try {
    const st = await stat(lockPath);
    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs < staleMs) return false;
    if (!resolveCrossHost(opts)) {
      let pid = 0;
      try {
        const raw = (await readFile(lockPath, "utf8")).trim().split(/\s+/)[0] ?? "";
        pid = Number(raw);
      } catch {
        /* unreadable → treat as reclaimable once stale */
      }
      if (pidAlive(pid)) return false;
    }
    // Confirm the same inode+mtime before unlink so a peer that already
    // reclaimed and took a new lock is not unlinked out from under them.
    const st2 = await stat(lockPath);
    if (st2.ino !== st.ino || st2.mtimeMs !== st.mtimeMs) return false;
    await unlink(lockPath);
    return true;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    return false;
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
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const label = opts?.label ?? path;
  const tempSweepOlderThanMs = opts?.tempSweepOlderThanMs ?? DEFAULT_TEMP_SWEEP_MS;
  const dir = dirname(lockPath);
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  for (;;) {
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(lockPath, "wx");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      await tryReclaimStaleLock(lockPath, opts);
      if (Date.now() - started > timeoutMs) {
        throw new Error(`file lock timeout: ${label}`, { cause: e });
      }
      await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 18)));
      continue;
    }
    try {
      await fh.writeFile(`${process.pid}\n`);
      await sweepStaleTempFiles(dir, tempSweepOlderThanMs);
      return await fn();
    } finally {
      await fh.close();
      try {
        await unlink(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
}
