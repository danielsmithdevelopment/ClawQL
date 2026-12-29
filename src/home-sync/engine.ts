import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { absPathForRel, collectLocalSyncFilesEffect, isExcludedRel } from "./collect.js";
import {
  contentTypeForRelPath,
  createDefaultObjectStorageClientEffect,
  fetchRemoteManifestEffect,
  ObjectStorageMissingEtagError,
  ObjectStoragePreconditionError,
  type ObjectStorageClient,
} from "./object-storage.js";
import { objectKeyForRelPath } from "./paths.js";
import { syncProviderProfile } from "./providers.js";
import type {
  ResolvedHomeSyncConfig,
  SyncFileEntry,
  SyncManifest,
  SyncPlanEntry,
  SyncRunResult,
} from "./types.js";
import { assertManifestSha256, sha256HexBuffer } from "./verify.js";

function normalizeSyncPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Merge local + remote shared erasure tombstones (audit U1). */
export function mergeErasureTombstones(
  local: ReadonlySet<string>,
  remote: SyncManifest | null
): Set<string> {
  const out = new Set<string>();
  for (const p of local) out.add(normalizeSyncPath(p));
  for (const p of remote?.erasureTombstones ?? []) {
    if (typeof p === "string" && p.trim()) out.add(normalizeSyncPath(p));
  }
  return out;
}

/**
 * Folders under home that may be a vault with its own deletion records: home, its
 * `Memory/`, and the same two for each company whose files are being synced.
 */
function vaultPrefixes(paths: Iterable<string>): Set<string> {
  const prefixes = new Set(["", "Memory/"]);
  for (const path of paths) {
    const org = normalizeSyncPath(path).match(/^orgs\/[^/]+\//)?.[0];
    if (org) prefixes.add(org).add(`${org}Memory/`);
  }
  return prefixes;
}

/** Deleted paths, relative to home. Throws when a list cannot be read: sync must not guess. */
async function loadLocalErasureTombstones(
  home: string,
  paths: Iterable<string>
): Promise<Set<string>> {
  const { loadErasureTombstonePaths } = await import("clawql-memory");
  const erased = new Set<string>();
  for (const prefix of vaultPrefixes(paths)) {
    for (const path of await loadErasureTombstonePaths(join(home, prefix))) {
      erased.add(`${prefix}${path}`);
    }
  }
  return erased;
}

/** Someone wrote a new note at a deleted path: let it sync again. */
async function clearLocalErasureTombstone(home: string, path: string): Promise<void> {
  const { clearErasureTombstonePath } = await import("clawql-memory");
  const reused = normalizeSyncPath(path);
  for (const prefix of vaultPrefixes([reused])) {
    if (reused.startsWith(prefix)) {
      await clearErasureTombstonePath(join(home, prefix), reused.slice(prefix.length));
    }
  }
}

export type SyncRunOptions = {
  dryRun?: boolean;
  force?: boolean;
};

export type SyncStatusResult = {
  config: ResolvedHomeSyncConfig;
  localCount: number;
  remoteCount: number;
  inSync: number;
  localOnly: string[];
  remoteOnly: string[];
  conflicts: string[];
};

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/**
 * Single-home / GCS escape hatch: unconditional puts (no concurrent-push safety).
 * Set `CLAWQL_SYNC_SINGLE_WRITER=1` when the vault has only one writer.
 */
export function syncSingleWriterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLAWQL_SYNC_SINGLE_WRITER?.trim() === "1";
}

/** Whether this push must use conditional PutObject (If-Match / If-None-Match). */
export function requiresConditionalPuts(
  config: ResolvedHomeSyncConfig,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (syncProviderProfile(config.provider).supportsConditionalPut) return true;
  return !syncSingleWriterEnabled(env);
}

function planPush(
  local: Map<string, { sha256: string }>,
  remote: SyncManifest | null,
  force: boolean
): SyncPlanEntry[] {
  const actions: SyncPlanEntry[] = [];
  const remoteFiles = remote?.files ?? {};
  for (const [path, entry] of local) {
    const remoteEntry = remoteFiles[path];
    if (!remoteEntry) {
      actions.push({ path, action: "upload", reason: "new locally" });
    } else if (remoteEntry.sha256 === entry.sha256) {
      actions.push({ path, action: "skip", reason: "in sync" });
    } else {
      actions.push({
        path,
        action: force ? "upload" : "conflict",
        reason: force ? "force overwrite remote" : "remote differs (use --force)",
      });
    }
  }
  return actions;
}

function planPull(
  local: Map<string, { sha256: string }>,
  remote: SyncManifest | null,
  force: boolean,
  erasureTombstones: ReadonlySet<string> = new Set()
): SyncPlanEntry[] {
  const actions: SyncPlanEntry[] = [];
  if (!remote) return actions;
  for (const [path, remoteEntry] of Object.entries(remote.files)) {
    // Never pull secrets / auth / WORM even if a teammate's manifest lists them.
    if (isExcludedRel(path)) {
      actions.push({ path, action: "skip", reason: "excluded from pull" });
      continue;
    }
    // Audit 4.07 / U1: erased notes must not come back from the team bucket.
    if (erasureTombstones.has(normalizeSyncPath(path))) {
      actions.push({ path, action: "skip", reason: "erasure tombstone" });
      continue;
    }
    const localEntry = local.get(path);
    if (!localEntry) {
      actions.push({ path, action: "download", reason: "new on remote" });
    } else if (localEntry.sha256 === remoteEntry.sha256) {
      actions.push({ path, action: "skip", reason: "in sync" });
    } else {
      actions.push({
        path,
        action: force ? "download" : "conflict",
        reason: force ? "force overwrite local" : "local differs (use --force)",
      });
    }
  }
  return actions;
}

export type ApplyUploadsResult = {
  uploaded: number;
  /** Paths that hit a 412 on conditional byte put (another home won). */
  byteConflicts: string[];
  /** Fresh object ETags from successful puts — stamped onto SyncFileEntry. */
  etagsByPath: Map<string, string>;
};

/**
 * Upload planned paths. When conditional puts are required: new paths use
 * If-None-Match *; overwrites use If-Match with the recorded (or live) ETag.
 * A 412 becomes a byte conflict — that path is not committed to the manifest.
 *
 * Create-only leftovers (object exists, no manifest entry): on 412, one GET
 * returns the remote bytes and ETag. If the bytes match local, treat as
 * uploaded and record that ETag. With `--force` and no manifest entry, use
 * If-Match on the live ETag (or unconditional put if the object is gone) so
 * leftovers can be overwritten on purpose.
 */
export async function applyUploads(
  client: ObjectStorageClient,
  config: ResolvedHomeSyncConfig,
  home: string,
  actions: SyncPlanEntry[],
  dryRun: boolean,
  remote: SyncManifest | null,
  conditional: boolean,
  force = false
): Promise<ApplyUploadsResult> {
  let uploaded = 0;
  const byteConflicts: string[] = [];
  const etagsByPath = new Map<string, string>();
  const remoteFiles = remote?.files ?? {};
  for (const a of actions) {
    if (a.action !== "upload") continue;
    const key = objectKeyForRelPath(config.prefix ?? "", a.path);
    if (dryRun) {
      uploaded += 1;
      continue;
    }
    const abs = absPathForRel(home, a.path);
    const body = await readFile(abs);
    const contentType = contentTypeForRelPath(a.path);
    if (!conditional) {
      const put = await client.putBytes(key, body, contentType);
      if (put.etag) etagsByPath.set(a.path, put.etag);
      uploaded += 1;
      continue;
    }
    const prior = remoteFiles[a.path];
    try {
      let put: { etag?: string };
      if (!prior) {
        if (force) {
          // Leftover object with no manifest entry: overwrite via live ETag.
          const live = (await client.getEtag(key))?.trim() || undefined;
          put = live
            ? await client.putBytes(key, body, contentType, { ifMatch: live })
            : await client.putBytes(key, body, contentType);
        } else {
          put = await client.putBytes(key, body, contentType, { ifNoneMatchStar: true });
        }
      } else {
        const ifMatch = prior.etag?.trim() || (await client.getEtag(key)) || undefined;
        if (!ifMatch) {
          // Object missing or no ETag — treat as create-only race / unsupported.
          put = await client.putBytes(key, body, contentType, { ifNoneMatchStar: true });
        } else {
          put = await client.putBytes(key, body, contentType, { ifMatch });
        }
      }
      if (put.etag) etagsByPath.set(a.path, put.etag);
      uploaded += 1;
    } catch (e) {
      if (e instanceof ObjectStoragePreconditionError) {
        // Create-only 412 with identical leftover bytes: adopt, do not stuck-conflict.
        if (!prior && !force) {
          const existing = await client.getBytesWithEtag(key);
          if (existing && sha256HexBuffer(existing.body) === sha256HexBuffer(body)) {
            const live = existing.etag?.trim();
            if (live) etagsByPath.set(a.path, live);
            uploaded += 1;
            continue;
          }
        }
        byteConflicts.push(a.path);
        continue;
      }
      throw e;
    }
  }
  return { uploaded, byteConflicts, etagsByPath };
}

async function applyDownloads(
  client: ObjectStorageClient,
  config: ResolvedHomeSyncConfig,
  home: string,
  actions: SyncPlanEntry[],
  dryRun: boolean,
  remote: SyncManifest | null
): Promise<number> {
  let count = 0;
  const remoteFiles = remote?.files ?? {};
  for (const a of actions) {
    if (a.action !== "download") continue;
    if (isExcludedRel(a.path)) continue;
    const key = objectKeyForRelPath(config.prefix ?? "", a.path);
    if (dryRun) {
      count += 1;
      continue;
    }
    const body = await client.getBytes(key);
    if (!body) continue;
    const expected = remoteFiles[a.path]?.sha256;
    if (expected) {
      assertManifestSha256(a.path, body, expected);
    }
    // C19: refuse pulling policy-feeding vault notes (same denylist as writeVaultTextFileAtomic).
    const policy = await isPolicyProtectedSyncDownload(a.path, body, home);
    if (policy.protected) {
      a.action = "skip";
      a.reason = policy.reason ?? "policy path refused (C19)";
      continue;
    }
    const abs = absPathForRel(home, a.path);
    await mkdir(dirname(abs), { recursive: true });
    const tmp = `${abs}.clawql-sync-tmp`;
    await writeFile(tmp, body);
    await rename(tmp, abs);
    count += 1;
  }
  return count;
}

export type SyncPolicyDownloadCheck = {
  readonly protected: boolean;
  readonly reason?: string;
};

/**
 * C19 CC4: use the real clawql-memory gate only. No hand-copied denylist.
 * - Import failure → fail closed for every Memory/*.md|cqk ("policy gate unavailable").
 * - Gate throw → refuse that file ("policy gate error").
 */
export async function isPolicyProtectedSyncDownload(
  relPath: string,
  body: Buffer | Uint8Array,
  home?: string
): Promise<SyncPolicyDownloadCheck> {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized.startsWith("Memory/") || !/\.(md|cqk)$/i.test(normalized)) {
    return { protected: false };
  }

  let assertVaultWriteAllowed: (typeof import("clawql-memory/vault/policy-protected-paths"))["assertVaultWriteAllowed"];
  try {
    ({ assertVaultWriteAllowed } = await import("clawql-memory/vault/policy-protected-paths"));
  } catch {
    // Declared dependency — a failed import is a packaging bug. Skip all Memory notes.
    return { protected: true, reason: "policy gate unavailable" };
  }

  try {
    const text = Buffer.from(body).toString("utf8");
    const check = await assertVaultWriteAllowed({
      path: normalized,
      content: text,
      vaultRoot: home,
    });
    if (check.protected) {
      return { protected: true, reason: "policy path refused (C19)" };
    }
    return { protected: false };
  } catch {
    // Gate threw — refuse this file (do not fall back to a weaker path-only copy).
    return { protected: true, reason: "policy gate error" };
  }
}

/**
 * Build a merged index: `local` overlays remote on overlap; remote-only paths
 * are retained. Callers that push must pass only *committed* local entries
 * (uploaded or already in sync) — never unresolved conflicts — via
 * {@link buildPushLocalCommitted} / {@link selectLocalOverlayForManifestWrite}.
 */
export function mergeManifestFiles(
  local: Map<string, SyncFileEntry>,
  remote: SyncManifest | null,
  erasureTombstones: ReadonlySet<string> = new Set()
): Record<string, SyncFileEntry> {
  const files: Record<string, SyncFileEntry> = {};
  if (remote?.files) {
    for (const [path, entry] of Object.entries(remote.files)) {
      if (erasureTombstones.has(normalizeSyncPath(path))) continue;
      files[path] = entry;
    }
  }
  for (const [path, entry] of local) {
    if (erasureTombstones.has(normalizeSyncPath(path))) continue;
    files[path] = entry;
  }
  return files;
}

/**
 * Paths whose local bytes are safe to record in the team manifest: uploaded in
 * this push, or already in sync with remote. Conflict paths are omitted so the
 * remote hash (and matching bucket bytes) stay authoritative.
 */
export function buildPushLocalCommitted(
  local: Map<string, SyncFileEntry>,
  actions: readonly SyncPlanEntry[]
): { localCommitted: Map<string, SyncFileEntry>; uploadedPaths: Set<string> } {
  const localCommitted = new Map<string, SyncFileEntry>();
  const uploadedPaths = new Set<string>();
  for (const a of actions) {
    const entry = local.get(a.path);
    if (!entry) continue;
    if (a.action === "upload") {
      uploadedPaths.add(a.path);
      localCommitted.set(a.path, entry);
    } else if (a.action === "skip") {
      localCommitted.set(a.path, entry);
    }
    // conflict / delete: do not overlay local
  }
  return { localCommitted, uploadedPaths };
}

/**
 * Drop uploaded paths whose remote manifest entry moved since plan time (another
 * home committed first or removed the path). Keep the remote entry; report those
 * paths as conflicts. A missing `nowSha` when the plan had one is also a conflict
 * so a concurrent plain removal cannot be resurrected by this push.
 */
export function selectLocalOverlayForManifestWrite(
  localCommitted: Map<string, SyncFileEntry>,
  uploadedPaths: ReadonlySet<string>,
  baselineRemote: SyncManifest | null,
  fetchedRemote: SyncManifest | null
): { overlay: Map<string, SyncFileEntry>; raceConflicts: string[] } {
  const overlay = new Map<string, SyncFileEntry>();
  const raceConflicts: string[] = [];
  const baselineFiles = baselineRemote?.files ?? {};
  const fetchedFiles = fetchedRemote?.files ?? {};
  for (const [path, entry] of localCommitted) {
    if (uploadedPaths.has(path)) {
      const plannedSha = baselineFiles[path]?.sha256;
      const nowSha = fetchedFiles[path]?.sha256;
      if (nowSha !== plannedSha) {
        // Moved to another hash, or removed (nowSha undefined while planned existed).
        // Same as our sha (idempotent) may still overlay.
        if (nowSha !== entry.sha256) {
          raceConflicts.push(path);
          continue;
        }
      }
    }
    overlay.set(path, entry);
  }
  return { overlay, raceConflicts };
}

/** Stamp fresh object ETags onto local entries after conditional byte puts. */
export function withUploadedEtags(
  local: Map<string, SyncFileEntry>,
  etagsByPath: ReadonlyMap<string, string>
): Map<string, SyncFileEntry> {
  if (etagsByPath.size === 0) return local;
  const out = new Map(local);
  for (const [path, etag] of etagsByPath) {
    const entry = out.get(path);
    if (!entry) continue;
    out.set(path, { ...entry, etag });
  }
  return out;
}

/** Delete bucket objects for newly shared erasure tombstones (audit U1). */
async function applyTombstoneDeletes(
  client: ObjectStorageClient,
  config: ResolvedHomeSyncConfig,
  remote: SyncManifest | null,
  erasureTombstones: ReadonlySet<string>,
  dryRun: boolean
): Promise<SyncPlanEntry[]> {
  const remoteFiles = remote?.files ?? {};
  const alreadyShared = new Set((remote?.erasureTombstones ?? []).map((p) => normalizeSyncPath(p)));
  const actions: SyncPlanEntry[] = [];
  for (const path of erasureTombstones) {
    const norm = normalizeSyncPath(path);
    // Delete when the object is still listed, or this is a new shared tombstone.
    if (!remoteFiles[path] && !remoteFiles[norm] && alreadyShared.has(norm)) continue;
    actions.push({ path: norm, action: "delete", reason: "erasure tombstone" });
    if (dryRun) continue;
    const key = objectKeyForRelPath(config.prefix ?? "", norm);
    await client.deleteObject(key);
  }
  return actions;
}

/** Max conditional put retries when another home wins the manifest race (P9). */
export const MANIFEST_WRITE_MAX_ATTEMPTS = 8;

export type ManifestWriteInput = {
  localCommitted: Map<string, SyncFileEntry>;
  uploadedPaths: ReadonlySet<string>;
  baselineRemote: SyncManifest | null;
  erasureTombstones?: ReadonlySet<string>;
};

export type ManifestWriteResult = {
  raceConflicts: string[];
};

/** Jittered backoff between conditional-put retries (50–400 ms, doubling). */
export function manifestWriteBackoffMs(attempt: number, random = Math.random): number {
  const base = Math.min(400, 50 * 2 ** attempt);
  return Math.floor(base * (0.5 + random() * 0.5));
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Re-fetch + merge + conditional put until the manifest lands or attempts are
 * exhausted. Only `localCommitted` overlays remote; uploaded paths whose remote
 * entry moved since plan time become race conflicts (remote kept).
 */
export function writeRemoteManifestEffect(
  client: ObjectStorageClient,
  config: ResolvedHomeSyncConfig,
  input: ManifestWriteInput,
  dryRun: boolean
): Effect.Effect<ManifestWriteResult, Error> {
  return Effect.gen(function* () {
    if (dryRun) return { raceConflicts: [] as string[] };
    const profile = syncProviderProfile(config.provider);
    const conditional = requiresConditionalPuts(config);
    if (!conditional && !profile.supportsConditionalPut) {
      // GCS (etc.) single-writer path: unconditional put after merge.
      console.warn(
        `[home-sync] ${profile.label}: CLAWQL_SYNC_SINGLE_WRITER=1 — unconditional manifest put; concurrent pushes can lose updates. Prefer R2 or S3 for team sync.`
      );
    }
    if (!profile.supportsConditionalPut && conditional) {
      return yield* Effect.fail(
        new Error(
          `home-sync: ${profile.label} does not support conditional PutObject (If-Match / If-None-Match); use R2 or S3 for concurrent team sync, or set CLAWQL_SYNC_SINGLE_WRITER=1 for a single-home vault`
        )
      );
    }
    const erasureTombstones = input.erasureTombstones ?? new Set<string>();
    const tombstoneList = [...erasureTombstones].sort();
    const allRaceConflicts = new Set<string>();
    const maxAttempts = conditional ? MANIFEST_WRITE_MAX_ATTEMPTS : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        yield* Effect.tryPromise({
          try: () => sleepMs(manifestWriteBackoffMs(attempt - 1)),
          catch: asError,
        });
      }
      const fetched = yield* Effect.tryPromise({
        try: async () => {
          if (!conditional) {
            const raw = await client.getJson<SyncManifest>(config.manifestKey);
            if (!raw || raw.version !== 1 || typeof raw.files !== "object") {
              return { remote: null as SyncManifest | null, etag: undefined as string | undefined };
            }
            return { remote: raw, etag: undefined as string | undefined };
          }
          const meta = await client.getJsonWithEtag<SyncManifest>(config.manifestKey);
          if (!meta) {
            return { remote: null as SyncManifest | null, etag: undefined as string | undefined };
          }
          const raw = meta.value;
          if (!raw || raw.version !== 1 || typeof raw.files !== "object") {
            return { remote: null as SyncManifest | null, etag: undefined as string | undefined };
          }
          return { remote: raw, etag: meta.etag };
        },
        catch: (e) => (e instanceof ObjectStorageMissingEtagError ? e : asError(e)),
      });
      const { overlay, raceConflicts } = selectLocalOverlayForManifestWrite(
        input.localCommitted,
        input.uploadedPaths,
        input.baselineRemote,
        fetched.remote
      );
      for (const p of raceConflicts) allRaceConflicts.add(p);
      const manifest: SyncManifest = {
        version: 1,
        updatedAt: new Date().toISOString(),
        files: mergeManifestFiles(overlay, fetched.remote, erasureTombstones),
        erasureTombstones: tombstoneList,
      };
      const putError = yield* Effect.tryPromise({
        try: async (): Promise<Error | null> => {
          try {
            if (!conditional) {
              await client.putJson(config.manifestKey, manifest);
              return null;
            }
            await client.putJson(
              config.manifestKey,
              manifest,
              fetched.etag ? { ifMatch: fetched.etag } : { ifNoneMatchStar: true }
            );
            return null;
          } catch (e) {
            return e instanceof Error ? e : asError(e);
          }
        },
        catch: asError,
      });
      if (!putError) return { raceConflicts: [...allRaceConflicts].sort() };
      if (putError instanceof ObjectStoragePreconditionError) continue;
      return yield* Effect.fail(putError);
    }
    return yield* Effect.fail(
      new Error(`home-sync: manifest write conflict after ${MANIFEST_WRITE_MAX_ATTEMPTS} attempts`)
    );
  });
}
export function runSyncPushEffect(opts: SyncRunOptions = {}): Effect.Effect<SyncRunResult, Error> {
  return Effect.gen(function* () {
    const { client, config } = yield* createDefaultObjectStorageClientEffect();
    const local = yield* collectLocalSyncFilesEffect(config.home, config.include);
    const remote = yield* fetchRemoteManifestEffect(client, config);
    const localHashes = new Map([...local.entries()].map(([k, v]) => [k, { sha256: v.sha256 }]));
    const localTombs = yield* Effect.tryPromise({
      try: () =>
        loadLocalErasureTombstones(config.home, [
          ...local.keys(),
          ...Object.keys(remote?.files ?? {}),
        ]),
      catch: asError,
    });
    const tombstones = mergeErasureTombstones(localTombs, remote);
    // Audit V2: a local file at a tombstoned path is intentional reuse — clear tombstone.
    const reused: string[] = [];
    for (const path of [...tombstones]) {
      if (!local.has(path) && !local.has(normalizeSyncPath(path))) continue;
      reused.push(path);
      tombstones.delete(path);
    }
    if (!opts.dryRun && reused.length) {
      yield* Effect.tryPromise({
        try: async () => {
          for (const p of reused) await clearLocalErasureTombstone(config.home, p);
        },
        catch: asError,
      });
    }
    const actions = planPush(localHashes, remote, Boolean(opts.force)).filter(
      (a) => !tombstones.has(normalizeSyncPath(a.path))
    );
    const dryRun = Boolean(opts.dryRun);
    const conditional = requiresConditionalPuts(config);
    const uploadResult = yield* Effect.tryPromise({
      try: () =>
        applyUploads(
          client,
          config,
          config.home,
          actions,
          dryRun,
          remote,
          conditional,
          Boolean(opts.force)
        ),
      catch: asError,
    });
    const actionsAfterBytes: SyncPlanEntry[] = actions.map((a) =>
      uploadResult.byteConflicts.includes(a.path)
        ? {
            path: a.path,
            action: "conflict" as const,
            reason: "remote object changed during upload (concurrent edit)",
          }
        : a
    );
    const deleteActions = yield* Effect.tryPromise({
      try: () => applyTombstoneDeletes(client, config, remote, tombstones, dryRun),
      catch: asError,
    });
    const localWithEtags = withUploadedEtags(local, uploadResult.etagsByPath);
    const { localCommitted, uploadedPaths } = buildPushLocalCommitted(
      localWithEtags,
      actionsAfterBytes
    );
    let raceConflicts: string[] = [];
    if (!dryRun) {
      const writeResult = yield* writeRemoteManifestEffect(
        client,
        config,
        {
          localCommitted,
          uploadedPaths,
          baselineRemote: remote,
          erasureTombstones: tombstones,
        },
        false
      );
      raceConflicts = writeResult.raceConflicts;
    }
    const raceActions: SyncPlanEntry[] = raceConflicts.map((path) => ({
      path,
      action: "conflict" as const,
      reason: "remote changed during push (concurrent edit)",
    }));
    return summarize(
      config,
      [...actionsAfterBytes, ...deleteActions, ...raceActions],
      uploadResult.uploaded,
      0,
      dryRun
    );
  });
}

/** Promise façade — prefer {@link runSyncPushEffect}. */
export async function runSyncPush(opts: SyncRunOptions = {}): Promise<SyncRunResult> {
  return Effect.runPromise(runSyncPushEffect(opts));
}

export function runSyncPullEffect(opts: SyncRunOptions = {}): Effect.Effect<SyncRunResult, Error> {
  return Effect.gen(function* () {
    const { client, config } = yield* createDefaultObjectStorageClientEffect();
    const local = yield* collectLocalSyncFilesEffect(config.home, config.include);
    const remote = yield* fetchRemoteManifestEffect(client, config);
    const localHashes = new Map([...local.entries()].map(([k, v]) => [k, { sha256: v.sha256 }]));
    const localTombs = yield* Effect.tryPromise({
      try: () =>
        loadLocalErasureTombstones(config.home, [
          ...local.keys(),
          ...Object.keys(remote?.files ?? {}),
        ]),
      catch: asError,
    });
    // U1: teammates honor shared manifest tombstones even without a local erase file.
    const tombstones = mergeErasureTombstones(localTombs, remote);
    const actions = planPull(localHashes, remote, Boolean(opts.force), tombstones);
    const dryRun = Boolean(opts.dryRun);
    const downloaded = yield* Effect.tryPromise({
      try: () => applyDownloads(client, config, config.home, actions, dryRun, remote),
      catch: asError,
    });
    // Drop any local copy that a teammate erased (shared tombstone) + derived indexes (V1).
    if (!dryRun) {
      for (const path of tombstones) {
        if (!local.has(path) && !local.has(normalizeSyncPath(path))) continue;
        const abs = absPathForRel(config.home, path);
        yield* Effect.tryPromise({
          try: () => unlink(abs).catch(() => undefined),
          catch: asError,
        }).pipe(Effect.ignore);
        yield* Effect.tryPromise({
          try: async () => {
            const { purgeDerivedStoresForVaultPath } = await import("clawql-memory");
            await purgeDerivedStoresForVaultPath(config.home, path);
          },
          catch: asError,
        }).pipe(Effect.ignore);
      }
    }
    return summarize(config, actions, 0, downloaded, dryRun);
  });
}

/** Promise façade — prefer {@link runSyncPullEffect}. */
export async function runSyncPull(opts: SyncRunOptions = {}): Promise<SyncRunResult> {
  return Effect.runPromise(runSyncPullEffect(opts));
}

export function runSyncStatusEffect(): Effect.Effect<SyncStatusResult, Error> {
  return Effect.gen(function* () {
    const { client, config } = yield* createDefaultObjectStorageClientEffect();
    const local = yield* collectLocalSyncFilesEffect(config.home, config.include);
    const remote = yield* fetchRemoteManifestEffect(client, config);
    const remoteFiles = remote?.files ?? {};
    const localOnly: string[] = [];
    const remoteOnly: string[] = [];
    const conflicts: string[] = [];
    let inSync = 0;

    for (const [path, entry] of local) {
      const r = remoteFiles[path];
      if (!r) localOnly.push(path);
      else if (r.sha256 === entry.sha256) inSync += 1;
      else conflicts.push(path);
    }
    for (const path of Object.keys(remoteFiles)) {
      if (!local.has(path)) remoteOnly.push(path);
    }

    return {
      config,
      localCount: local.size,
      remoteCount: Object.keys(remoteFiles).length,
      inSync,
      localOnly,
      remoteOnly,
      conflicts,
    };
  });
}

/** Promise façade — prefer {@link runSyncStatusEffect}. */
export async function runSyncStatus(): Promise<SyncStatusResult> {
  return Effect.runPromise(runSyncStatusEffect());
}

function summarize(
  config: ResolvedHomeSyncConfig,
  actions: SyncPlanEntry[],
  uploaded: number,
  downloaded: number,
  dryRun: boolean
): SyncRunResult {
  const skipped = actions.filter((a) => a.action === "skip").length;
  const conflicts = actions.filter((a) => a.action === "conflict").length;
  return {
    provider: config.provider,
    bucket: config.bucket,
    prefix: config.prefix ?? "",
    uploaded,
    downloaded,
    skipped,
    conflicts,
    dryRun,
    actions,
  };
}

export function formatSyncResult(result: SyncRunResult, mode: "push" | "pull"): string {
  const lines: string[] = [];
  lines.push(
    `${mode === "push" ? "Push" : "Pull"} ${result.dryRun ? "(dry run) " : ""}` +
      `→ ${result.provider}://${result.bucket}/${result.prefix || ""}`
  );
  if (mode === "push") lines.push(`  uploaded: ${result.uploaded}`);
  else lines.push(`  downloaded: ${result.downloaded}`);
  lines.push(`  skipped:  ${result.skipped}`);
  const deleted = result.actions.filter((a) => a.action === "delete").length;
  if (deleted) lines.push(`  deleted:  ${deleted} (erasure tombstones)`);
  if (result.conflicts) lines.push(`  conflicts: ${result.conflicts} (use --force to overwrite)`);
  const interesting = result.actions.filter((a) => a.action !== "skip").slice(0, 20);
  if (interesting.length) {
    lines.push("");
    for (const a of interesting) {
      lines.push(`  ${a.action.padEnd(8)} ${a.path} — ${a.reason}`);
    }
    if (result.actions.filter((a) => a.action !== "skip").length > 20) {
      lines.push("  …");
    }
  }
  return lines.join("\n");
}

export function formatSyncStatus(status: SyncStatusResult): string {
  const { config } = status;
  const lines: string[] = [
    `Team sync: ${config.provider}://${config.bucket}/${config.prefix ?? ""}`,
    `  local files:  ${status.localCount}`,
    `  remote files: ${status.remoteCount}`,
    `  in sync:      ${status.inSync}`,
    `  local only:   ${status.localOnly.length}`,
    `  remote only:  ${status.remoteOnly.length}`,
    `  conflicts:    ${status.conflicts.length}`,
  ];
  if (status.conflicts.length) {
    lines.push("");
    lines.push("  Conflicts (both changed):");
    for (const p of status.conflicts.slice(0, 10)) lines.push(`    ${p}`);
    if (status.conflicts.length > 10) lines.push("    …");
  }
  return lines.join("\n");
}
