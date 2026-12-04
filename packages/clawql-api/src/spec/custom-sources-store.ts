/**
 * Read/write ~/.ClawQL/sources.json (or $CLAWQL_HOME/sources.json).
 */

import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  emptyCustomSourcesFile,
  type CustomSourceEntry,
  type CustomSourcesFile,
} from "./custom-sources-types.js";
import { assertSafeSourceId, isReservedSourceId } from "./custom-sources-security.js";
import { Effect } from "effect";

const FILE_MODE = 0o600;

export function resolveClawqlHome(): string {
  const raw = process.env.CLAWQL_HOME?.trim();
  if (raw) return resolve(raw);
  return resolve(homedir(), ".ClawQL");
}

export function getCustomSourcesFilePath(home = resolveClawqlHome()): string {
  return join(home, "sources.json");
}

export function getCustomSourceCacheDir(id: string, home = resolveClawqlHome()): string {
  const safeId = assertSafeSourceId(id);
  const base = resolve(join(home, "sources"));
  const dir = resolve(base, safeId);
  if (dir !== base && !dir.startsWith(`${base}${sep}`)) {
    throw new Error("Invalid source id path");
  }
  return dir;
}

async function readCustomSourcesFileImpl(home = resolveClawqlHome()): Promise<CustomSourcesFile> {
  const path = getCustomSourcesFilePath(home);
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return emptyCustomSourcesFile();
    }
    const o = parsed as Partial<CustomSourcesFile>;
    const sources = Array.isArray(o.sources) ? o.sources : [];
    const kept: CustomSourceEntry[] = [];
    for (const raw of sources) {
      if (!isCustomSourceEntry(raw)) continue;
      // DD1: quarantine reserved IFC ids already present in sources.json.
      if (isReservedSourceId(raw.id)) {
        console.error(
          `[custom-sources] Quarantined reserved source id "${raw.id}" from sources.json (IFC). Remove or rename it.`
        );
        continue;
      }
      try {
        assertSafeSourceId(raw.id);
      } catch (e: unknown) {
        console.error(
          `[custom-sources] Quarantined invalid source id "${raw.id}":`,
          e instanceof Error ? e.message : e
        );
        continue;
      }
      kept.push(raw);
    }
    return {
      version: 1,
      sources: kept,
    };
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return emptyCustomSourcesFile();
    throw e;
  }
}

export function readCustomSourcesFileEffect(
  home = resolveClawqlHome()
): Effect.Effect<CustomSourcesFile, Error> {
  return Effect.tryPromise({
    try: () => readCustomSourcesFileImpl(home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link readCustomSourcesFileEffect} for Effect callers. */
export async function readCustomSourcesFile(
  home = resolveClawqlHome()
): Promise<CustomSourcesFile> {
  return Effect.runPromise(readCustomSourcesFileEffect(home));
}

function isCustomSourceEntry(v: unknown): v is CustomSourceEntry {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.name === "string" &&
    typeof o.kind === "string" &&
    typeof o.addedAt === "string"
  );
}

async function writeCustomSourcesFileImpl(
  file: CustomSourcesFile,
  home = resolveClawqlHome()
): Promise<string> {
  const path = getCustomSourcesFilePath(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, {
    encoding: "utf8",
    mode: FILE_MODE,
  });
  await chmod(path, FILE_MODE);
  return path;
}

export function writeCustomSourcesFileEffect(
  file: CustomSourcesFile,
  home = resolveClawqlHome()
): Effect.Effect<string, Error> {
  return Effect.tryPromise({
    try: () => writeCustomSourcesFileImpl(file, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link writeCustomSourcesFileEffect} for Effect callers. */
export async function writeCustomSourcesFile(
  file: CustomSourcesFile,
  home = resolveClawqlHome()
): Promise<string> {
  return Effect.runPromise(writeCustomSourcesFileEffect(file, home));
}

async function upsertCustomSourceImpl(
  entry: CustomSourceEntry,
  home = resolveClawqlHome()
): Promise<{ path: string; entry: CustomSourceEntry }> {
  const file = await readCustomSourcesFile(home);
  const idx = file.sources.findIndex((s) => s.id === entry.id);
  if (idx >= 0) file.sources[idx] = entry;
  else file.sources.push(entry);
  const path = await writeCustomSourcesFile(file, home);
  return { path, entry };
}

export function upsertCustomSourceEffect(
  entry: CustomSourceEntry,
  home = resolveClawqlHome()
): Effect.Effect<{ path: string; entry: CustomSourceEntry }, Error> {
  return Effect.tryPromise({
    try: () => upsertCustomSourceImpl(entry, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link upsertCustomSourceEffect} for Effect callers. */
export async function upsertCustomSource(
  entry: CustomSourceEntry,
  home = resolveClawqlHome()
): Promise<{ path: string; entry: CustomSourceEntry }> {
  return Effect.runPromise(upsertCustomSourceEffect(entry, home));
}

async function removeCustomSourceImpl(id: string, home = resolveClawqlHome()): Promise<boolean> {
  const safeId = assertSafeSourceId(id);
  const file = await readCustomSourcesFile(home);
  const next = file.sources.filter((s) => s.id !== safeId);
  if (next.length === file.sources.length) return false;
  await writeCustomSourcesFile({ version: 1, sources: next }, home);
  return true;
}

export function removeCustomSourceEffect(
  id: string,
  home = resolveClawqlHome()
): Effect.Effect<boolean, Error> {
  return Effect.tryPromise({
    try: () => removeCustomSourceImpl(id, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link removeCustomSourceEffect} for Effect callers. */
export async function removeCustomSource(id: string, home = resolveClawqlHome()): Promise<boolean> {
  return Effect.runPromise(removeCustomSourceEffect(id, home));
}

async function ensureSourceCacheDirImpl(id: string, home = resolveClawqlHome()): Promise<string> {
  const dir = getCustomSourceCacheDir(id, home);
  await mkdir(dir, { recursive: true });
  const base = resolve(join(home, "sources"));
  const resolvedBase = realpathSync.native(base);
  const resolvedDir = realpathSync.native(dir);
  if (resolvedDir !== resolvedBase && !resolvedDir.startsWith(`${resolvedBase}${sep}`)) {
    throw new Error("Invalid source id path");
  }
  return resolvedDir;
}

export function ensureSourceCacheDirEffect(
  id: string,
  home = resolveClawqlHome()
): Effect.Effect<string, Error> {
  return Effect.tryPromise({
    try: () => ensureSourceCacheDirImpl(id, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link ensureSourceCacheDirEffect} for Effect callers. */
export async function ensureSourceCacheDir(
  id: string,
  home = resolveClawqlHome()
): Promise<string> {
  return Effect.runPromise(ensureSourceCacheDirEffect(id, home));
}
