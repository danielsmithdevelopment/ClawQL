import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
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
 * Force full content hashing even when size+mtime match a prior entry.
 * Break-glass for clock-skew / copy-without-mtime-preserve environments.
 */
export function syncAlwaysHashEnabled(): boolean {
  const v = process.env.CLAWQL_SYNC_ALWAYS_HASH?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * Reuse a prior sha256 when size and mtimeMs both match. Avoids reading file
 * contents on every collect for the common "already in sync" path.
 */
export function reuseSha256IfUnchanged(
  st: { size: number; mtimeMs: number },
  prior: SyncFileEntry | undefined,
  alwaysHash: boolean
): string | undefined {
  if (alwaysHash || !prior) return undefined;
  if (prior.size !== st.size) return undefined;
  if (prior.mtimeMs !== st.mtimeMs) return undefined;
  if (!/^[a-f0-9]{64}$/i.test(prior.sha256)) return undefined;
  return prior.sha256.toLowerCase();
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
  priorByRel: ReadonlyMap<string, SyncFileEntry> | undefined,
  alwaysHash: boolean
): Promise<void> {
  const rel = toPosixRel(home, absPath);
  if (isExcludedRel(rel)) return;
  const st = await stat(absPath);
  if (!st.isFile()) return;
  const reused = reuseSha256IfUnchanged(st, priorByRel?.get(rel), alwaysHash);
  out.set(rel, {
    sha256: reused ?? (await sha256File(absPath)),
    size: st.size,
    mtimeMs: st.mtimeMs,
  });
}

async function walkDir(
  absDir: string,
  home: string,
  out: Map<string, SyncFileEntry>,
  priorByRel: ReadonlyMap<string, SyncFileEntry> | undefined,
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
    if (ent.isDirectory()) await walkDir(abs, home, out, priorByRel, alwaysHash);
    else if (ent.isFile()) await walkFile(abs, home, out, priorByRel, alwaysHash);
  }
}

export type CollectLocalSyncOptions = {
  /**
   * Prior entries (usually the remote manifest). When size+mtime match, the
   * prior sha256 is reused without reading file bytes.
   */
  priorEntries?: ReadonlyMap<string, SyncFileEntry> | Readonly<Record<string, SyncFileEntry>>;
};

function asPriorMap(
  prior: CollectLocalSyncOptions["priorEntries"]
): ReadonlyMap<string, SyncFileEntry> | undefined {
  if (!prior) return undefined;
  if (prior instanceof Map) return prior;
  return new Map(Object.entries(prior));
}

/** Collect syncable files under CLAWQL_HOME (Effect-primary). */
export function collectLocalSyncFilesEffect(
  home: string,
  include: string[],
  opts: CollectLocalSyncOptions = {}
): Effect.Effect<Map<string, SyncFileEntry>, Error> {
  return Effect.tryPromise({
    try: async () => {
      const out = new Map<string, SyncFileEntry>();
      const priorByRel = asPriorMap(opts.priorEntries);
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
        if (st.isDirectory()) await walkDir(abs, home, out, priorByRel, alwaysHash);
        else if (st.isFile()) await walkFile(abs, home, out, priorByRel, alwaysHash);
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
