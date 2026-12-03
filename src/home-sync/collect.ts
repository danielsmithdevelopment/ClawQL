import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Effect } from "effect";
import { ALWAYS_EXCLUDE_PREFIXES, ALWAYS_EXCLUDE_REL } from "./paths.js";
import type { SyncFileEntry } from "./types.js";

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

async function sha256File(absPath: string): Promise<string> {
  const buf = await readFile(absPath);
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Force full content hashing even when the local stat cache matches.
 * Break-glass for unusual filesystems or debugging.
 */
export function syncAlwaysHashEnabled(): boolean {
  const v = process.env.CLAWQL_SYNC_ALWAYS_HASH?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Local-only hash cache entry — never derived from the remote team manifest. */
export type LocalHashCacheEntry = {
  inode: number;
  size: number;
  /** BigInt mtime ns as decimal string (JSON-safe). */
  mtimeNs: string;
  /** Change time (ms). Updated by writes and `utimes`/`touch -r`; not user-settable alone. */
  ctimeMs: number;
  sha256: string;
};

export type LocalHashCacheFile = {
  version: 1;
  files: Record<string, LocalHashCacheEntry>;
};

export const LOCAL_HASH_CACHE_REL = ".clawql/sync-local-hash-cache.v1.json";

export type StatFingerprint = {
  inode: number;
  size: number;
  mtimeNs: string;
  ctimeMs: number;
};

/**
 * Build a fingerprint from Node `fs.Stats` obtained with `{ bigint: true }`
 * so `mtimeNs` is a real nanosecond BigInt (not derived from ms).
 */
export function fingerprintFromStats(st: {
  ino: number | bigint;
  size: number | bigint;
  mtimeNs: bigint;
  ctimeMs: number | bigint;
}): StatFingerprint {
  return {
    inode: Number(st.ino),
    size: Number(st.size),
    mtimeNs: st.mtimeNs.toString(),
    ctimeMs: Number(st.ctimeMs),
  };
}

/**
 * Reuse a locally cached sha256 only when inode + size + mtimeNs + ctimeMs all
 * match. Does **not** accept remote-manifest metadata (team mtimes are not local
 * integrity signals). A content rewrite that restores size+mtime via `touch -r`
 * still bumps ctime, so the cache misses and we re-hash.
 */
export function reuseSha256FromLocalCache(
  fp: StatFingerprint,
  prior: LocalHashCacheEntry | undefined,
  alwaysHash: boolean
): string | undefined {
  if (alwaysHash || !prior) return undefined;
  if (prior.inode !== fp.inode) return undefined;
  if (prior.size !== fp.size) return undefined;
  if (prior.mtimeNs !== fp.mtimeNs) return undefined;
  if (prior.ctimeMs !== fp.ctimeMs) return undefined;
  if (!/^[a-f0-9]{64}$/i.test(prior.sha256)) return undefined;
  return prior.sha256.toLowerCase();
}

/** @deprecated Use {@link reuseSha256FromLocalCache}. Kept for one release as a rename guide. */
export function reuseSha256IfUnchanged(
  st: { size: number; mtimeMs: number },
  prior: SyncFileEntry | undefined,
  alwaysHash: boolean
): string | undefined {
  // Intentionally never reuses SyncFileEntry from a remote manifest.
  void st;
  void prior;
  void alwaysHash;
  return undefined;
}

export function localHashCachePath(home: string): string {
  return join(home, LOCAL_HASH_CACHE_REL);
}

export async function loadLocalHashCache(home: string): Promise<LocalHashCacheFile> {
  const abs = localHashCachePath(home);
  try {
    const raw = await readFile(abs, "utf8");
    const parsed = JSON.parse(raw) as LocalHashCacheFile;
    if (parsed?.version !== 1 || typeof parsed.files !== "object" || !parsed.files) {
      return { version: 1, files: {} };
    }
    return parsed;
  } catch {
    return { version: 1, files: {} };
  }
}

export async function saveLocalHashCache(home: string, cache: LocalHashCacheFile): Promise<void> {
  const abs = localHashCachePath(home);
  await mkdir(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  const { rename } = await import("node:fs/promises");
  await rename(tmp, abs);
}

function toPosixRel(home: string, absPath: string): string {
  return relative(home, absPath).split("\\").join("/");
}

/** True when a relative path must never sync (push or pull). */
export function isExcludedRel(rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized === "." || ALWAYS_EXCLUDE_REL.has(normalized)) return true;
  if (normalized.includes("..")) return true;
  if (normalized.includes("/.")) return true; // hidden dirs
  for (const prefix of ALWAYS_EXCLUDE_PREFIXES) {
    if (normalized === prefix.slice(0, -1) || normalized.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Resolve a sync relative path under home. Rejects absolute paths, `..`, and
 * anything that escapes the home after normalize (audit 2.07).
 */
export function assertSafeSyncRelPath(home: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0")) {
    throw new Error(`Unsafe sync path: ${relPath}`);
  }
  if (normalized.split("/").some((seg) => seg === ".." || seg === "")) {
    throw new Error(`Unsafe sync path: ${relPath}`);
  }
  if (isExcludedRel(normalized)) {
    throw new Error(`Excluded sync path: ${relPath}`);
  }
  const root = resolve(home);
  const abs = resolve(root, normalized);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    throw new Error(`Unsafe sync path escapes home: ${relPath}`);
  }
  return abs;
}

async function walkFile(
  absPath: string,
  home: string,
  out: Map<string, SyncFileEntry>,
  cacheFiles: Record<string, LocalHashCacheEntry>,
  nextCache: Record<string, LocalHashCacheEntry>,
  alwaysHash: boolean
): Promise<void> {
  const rel = toPosixRel(home, absPath);
  if (isExcludedRel(rel)) return;
  const st = await stat(absPath, { bigint: true });
  if (!st.isFile()) return;
  const fp = fingerprintFromStats(st);
  const reused = reuseSha256FromLocalCache(fp, cacheFiles[rel], alwaysHash);
  const sha256 = reused ?? (await sha256File(absPath));
  out.set(rel, {
    sha256,
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
  });
  nextCache[rel] = { ...fp, sha256 };
}

async function walkDir(
  absDir: string,
  home: string,
  out: Map<string, SyncFileEntry>,
  cacheFiles: Record<string, LocalHashCacheEntry>,
  nextCache: Record<string, LocalHashCacheEntry>,
  alwaysHash: boolean
): Promise<void> {
  const relDir = toPosixRel(home, absDir);
  if (relDir !== "" && isExcludedRel(relDir)) return;
  let entries;
  try {
    entries = await readdir(absDir, { withFileTypes: true });
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    throw e;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    const abs = join(absDir, ent.name);
    if (ent.isDirectory()) await walkDir(abs, home, out, cacheFiles, nextCache, alwaysHash);
    else if (ent.isFile()) await walkFile(abs, home, out, cacheFiles, nextCache, alwaysHash);
  }
}

export type CollectLocalSyncOptions = {
  /** Skip writing the local hash cache (tests / dry collect). */
  skipCacheWrite?: boolean;
};

/** Collect syncable files under CLAWQL_HOME (Effect-primary). */
export function collectLocalSyncFilesEffect(
  home: string,
  include: string[],
  opts: CollectLocalSyncOptions = {}
): Effect.Effect<Map<string, SyncFileEntry>, Error> {
  return Effect.tryPromise({
    try: async () => {
      const out = new Map<string, SyncFileEntry>();
      const cache = await loadLocalHashCache(home);
      const nextCache: Record<string, LocalHashCacheEntry> = {};
      const alwaysHash = syncAlwaysHashEnabled();
      for (const item of include) {
        const rel = item.replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rel || isExcludedRel(rel)) continue;
        const abs = join(home, rel);
        const st = await stat(abs).catch((e: unknown) => {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
          throw e;
        });
        if (!st) continue;
        if (st.isDirectory()) await walkDir(abs, home, out, cache.files, nextCache, alwaysHash);
        else if (st.isFile()) await walkFile(abs, home, out, cache.files, nextCache, alwaysHash);
      }
      if (!opts.skipCacheWrite) {
        await saveLocalHashCache(home, { version: 1, files: nextCache });
      }
      return out;
    },
    catch: asError,
  });
}

/** Promise façade — prefer {@link collectLocalSyncFilesEffect}. */
export async function collectLocalSyncFiles(
  home: string,
  include: string[],
  opts: CollectLocalSyncOptions = {}
): Promise<Map<string, SyncFileEntry>> {
  return Effect.runPromise(collectLocalSyncFilesEffect(home, include, opts));
}

export function absPathForRel(home: string, relPath: string): string {
  return assertSafeSyncRelPath(home, relPath);
}
