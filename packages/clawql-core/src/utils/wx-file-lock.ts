/**
 * Exclusive file lock via `path.lock` + `wx`.
 *
 * Stale recovery: if the lock file is older than `staleMs` and (same-host) the
 * recorded pid is dead, unlink and retry. Cross-host shared homes reclaim by
 * age alone (`crossHost: true` or `CLAWQL_WX_LOCK_CROSS_HOST=1`).
 */

import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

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
};

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 30_000;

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
    await unlink(lockPath);
    return true;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    return false;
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
  await mkdir(dirname(lockPath), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      const fh = await open(lockPath, "wx");
      try {
        await fh.writeFile(`${process.pid}\n`);
        return await fn();
      } finally {
        await fh.close();
        try {
          await unlink(lockPath);
        } catch {
          /* ignore */
        }
      }
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      await tryReclaimStaleLock(lockPath, opts);
      if (Date.now() - started > timeoutMs) {
        throw new Error(`file lock timeout: ${label}`, { cause: e });
      }
      await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 18)));
    }
  }
}
