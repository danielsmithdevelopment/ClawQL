/**
 * Company deletion records for one vault: which content must never be exported
 * again (`.clawql/erasure-deny.json`) and which paths sync must never bring back
 * (`.clawql/erasure-tombstones.json`).
 *
 * Every read and write goes through the shared state helper, so two servers
 * cannot overwrite each other. A vault outside `$CLAWQL_HOME` stays on files.
 *
 * Losing a record can bring deleted content back, so a missing store is empty
 * but a damaged or unreachable one is always an error.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Data, Effect } from "effect";

import { readJsonObjectFile, updateJsonObject } from "./atomic-json-file.js";
import {
  listPostgresJsonStatePaths,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
} from "./postgres-json-state.js";

export class VaultErasureRecordsError extends Data.TaggedError("VaultErasureRecordsError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type ErasureDenyEntry = {
  contentHash: string;
  pathId: string;
  noteId?: string;
  erasedAt: string;
};

export type ErasureDenyFile = {
  version: 1;
  entries: ErasureDenyEntry[];
};

export type ErasureTombstoneEntry = {
  path: string;
  pathId?: string;
  contentHash?: string;
  erasedAt: string;
};

export type ErasureTombstoneFile = {
  version: 1;
  entries: ErasureTombstoneEntry[];
};

type RecordKind<Entry> = {
  readonly file: string;
  /** What makes two entries the same record. */
  readonly keyOf: (entry: Entry) => unknown;
};

const DENY: RecordKind<ErasureDenyEntry> = {
  file: "erasure-deny.json",
  keyOf: (entry) => entry.contentHash,
};

const TOMBSTONES: RecordKind<ErasureTombstoneEntry> = {
  file: "erasure-tombstones.json",
  keyOf: (entry) => (typeof entry.path === "string" ? toPosix(entry.path) : undefined),
};

/** Files already copied into the Postgres row, by content hash. */
type Stored<Entry> = { readonly entries: Entry[]; readonly importedFiles: string[] };

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

function recordPath<Entry>(vaultRoot: string, kind: RecordKind<Entry>): string {
  return join(vaultRoot, ".clawql", kind.file);
}

function kindOfPath(path: string): RecordKind<unknown> | null {
  const name = toPosix(path).match(/\/\.clawql\/([^/]+)$/)?.[1];
  const kind = [DENY, TOMBSTONES].find((candidate) => candidate.file === name);
  return (kind as RecordKind<unknown> | undefined) ?? null;
}

/** True for the two record files, wherever the vault is. */
export function isVaultErasureRecordPath(path: string): boolean {
  return kindOfPath(path) !== null;
}

function parseStored<Entry>(
  body: Record<string, unknown> | null,
  kind: RecordKind<Entry>,
  path: string
): Stored<Entry> {
  if (!body) return { entries: [], importedFiles: [] };
  const entries = body.entries as Entry[];
  const usable =
    body.version === 1 &&
    Array.isArray(entries) &&
    entries.every((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const key = kind.keyOf(entry);
      return typeof key === "string" && key.length > 0;
    });
  if (!usable)
    throw new Error(`corrupt deletion records (expected version 1 + entries[]): ${path}`);
  return {
    entries,
    importedFiles: Array.isArray(body.importedFiles)
      ? body.importedFiles.filter((hash): hash is string => typeof hash === "string")
      : [],
  };
}

/** Records still in a file from before the vault moved to Postgres, or written by an older server. */
async function readLeftoverFile<Entry>(
  path: string,
  kind: RecordKind<Entry>
): Promise<{ readonly hash: string; readonly entries: Entry[] } | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw cause;
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch (cause) {
    throw new Error(`corrupt deletion records (not JSON): ${path}`, { cause });
  }
  return {
    hash: createHash("sha256").update(raw, "utf8").digest("hex"),
    entries: parseStored(body, kind, path).entries,
  };
}

/**
 * One atomic change. In Postgres mode it first takes in each leftover file once.
 * Remembering the file's hash keeps a tombstone that was cleared later from
 * coming back out of the old file.
 */
async function changeRecords<Entry>(
  path: string,
  kind: RecordKind<Entry>,
  change: (entries: Entry[]) => Entry[],
  env: NodeJS.ProcessEnv
): Promise<Entry[]> {
  const leftover = shouldUsePostgresJsonState(path, env)
    ? await readLeftoverFile(path, kind)
    : null;
  let result: Entry[] = [];
  await updateJsonObject(
    path,
    (current) => {
      let { entries, importedFiles } = parseStored(current, kind, path);
      if (leftover && !importedFiles.includes(leftover.hash)) {
        const known = new Set(entries.map(kind.keyOf));
        entries = [...entries, ...leftover.entries.filter((e) => !known.has(kind.keyOf(e)))];
        importedFiles = [...importedFiles, leftover.hash];
      }
      result = change(entries);
      return { version: 1, entries: result, ...(importedFiles.length ? { importedFiles } : {}) };
    },
    env
  );
  return result;
}

async function readRecords<Entry>(
  path: string,
  kind: RecordKind<Entry>,
  env: NodeJS.ProcessEnv
): Promise<Entry[]> {
  const stored = parseStored(await readJsonObjectFile(path, env), kind, path);
  if (!shouldUsePostgresJsonState(path, env)) return stored.entries;
  const leftover = await readLeftoverFile(path, kind);
  if (!leftover || stored.importedFiles.includes(leftover.hash)) return stored.entries;
  return changeRecords(path, kind, (entries) => entries, env);
}

/** Add a record, or update it. A retry that knows less keeps what the first try recorded. */
function put<Entry>(kind: RecordKind<Entry>, next: Entry): (entries: Entry[]) => Entry[] {
  const isSame = (entry: Entry) => kind.keyOf(entry) === kind.keyOf(next);
  return (entries) => [
    ...entries.filter((entry) => !isSame(entry)),
    { ...entries.find(isSame), ...next },
  ];
}

function attempt<A>(
  what: string,
  run: () => Promise<A>
): Effect.Effect<A, VaultErasureRecordsError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new VaultErasureRecordsError({
        message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });
}

/** Refuse to export this content again. */
export function appendErasureDenyRecordEffect(
  vaultRoot: string,
  entry: Omit<ErasureDenyEntry, "erasedAt"> & { readonly erasedAt?: string },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ErasureDenyFile, VaultErasureRecordsError> {
  const next: ErasureDenyEntry = {
    contentHash: entry.contentHash,
    pathId: entry.pathId,
    ...(entry.noteId ? { noteId: entry.noteId } : {}),
    erasedAt: entry.erasedAt ?? new Date().toISOString(),
  };
  return attempt("could not record the deleted content", async () => ({
    version: 1 as const,
    entries: await changeRecords(recordPath(vaultRoot, DENY), DENY, put(DENY, next), env),
  }));
}

export function readErasureDenyRecordsEffect(
  vaultRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ErasureDenyFile, VaultErasureRecordsError> {
  return attempt("could not read the deleted-content list", async () => ({
    version: 1 as const,
    entries: await readRecords(recordPath(vaultRoot, DENY), DENY, env),
  }));
}

/** Refuse to sync this path back. */
export function appendErasureTombstoneRecordEffect(
  vaultRoot: string,
  entry: Omit<ErasureTombstoneEntry, "erasedAt"> & { readonly erasedAt?: string },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ErasureTombstoneFile, VaultErasureRecordsError> {
  const next: ErasureTombstoneEntry = {
    path: toPosix(entry.path),
    ...(entry.pathId ? { pathId: entry.pathId } : {}),
    ...(entry.contentHash ? { contentHash: entry.contentHash } : {}),
    erasedAt: entry.erasedAt ?? new Date().toISOString(),
  };
  return attempt("could not record the deleted path", async () => ({
    version: 1 as const,
    entries: await changeRecords(
      recordPath(vaultRoot, TOMBSTONES),
      TOMBSTONES,
      put(TOMBSTONES, next),
      env
    ),
  }));
}

export function readErasureTombstoneRecordsEffect(
  vaultRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ErasureTombstoneFile, VaultErasureRecordsError> {
  return attempt("could not read the deleted-path list", async () => ({
    version: 1 as const,
    entries: await readRecords(recordPath(vaultRoot, TOMBSTONES), TOMBSTONES, env),
  }));
}

/** Let a path sync again because someone wrote a new note there. */
export function clearErasureTombstoneRecordEffect(
  vaultRoot: string,
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, VaultErasureRecordsError> {
  const target = recordPath(vaultRoot, TOMBSTONES);
  const reused = toPosix(path);
  const others = (entries: ErasureTombstoneEntry[]) =>
    entries.filter((entry) => toPosix(entry.path) !== reused);
  return attempt("could not clear the deleted path", async () => {
    const entries = await readRecords(target, TOMBSTONES, env);
    if (others(entries).length === entries.length) return;
    await changeRecords(target, TOMBSTONES, others, env);
  });
}

/**
 * Deleted-content hashes of every company under one home. An export of a hosted
 * gateway's records covers all companies, so it needs all of their lists.
 */
export function readAllOrgErasureDenyHashesEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ReadonlySet<string>, VaultErasureRecordsError> {
  return attempt("could not read every company's deleted-content list", async () => {
    const home = resolveStateHome(env);
    const orgIds = new Set<string>();
    try {
      for (const entry of await readdir(join(home, "orgs"), { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) orgIds.add(entry.name);
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code !== "ENOENT") throw cause;
    }
    if (stateDatabaseUrl(env)) {
      for (const path of await listPostgresJsonStatePaths(env)) {
        const orgId = path.match(/^orgs\/([^/]+)\/(?:Memory\/)?\.clawql\/erasure-deny\.json$/)?.[1];
        if (orgId) orgIds.add(orgId);
      }
    }
    const hashes = new Set<string>();
    for (const orgId of orgIds) {
      for (const vault of [join(home, "orgs", orgId), join(home, "orgs", orgId, "Memory")]) {
        for (const entry of await readRecords(recordPath(vault, DENY), DENY, env)) {
          hashes.add(entry.contentHash);
        }
      }
    }
    return hashes;
  });
}

/** Take a leftover record file into Postgres. Safe to repeat; the row's own entries win. */
export async function importVaultErasureRecordFile(
  path: string,
  env: NodeJS.ProcessEnv
): Promise<{ readonly entries: number }> {
  const kind = kindOfPath(path);
  if (!kind) throw new Error(`not a deletion record file: ${path}`);
  const entries = await changeRecords(path, kind, (current) => current, env);
  return { entries: entries.length };
}
