/**
 * Issued API key id → org store index.
 *
 * Written when a key is issued and removed on revoke or org purge so a
 * gateway request can open one org store instead of scanning every org.
 */

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Data, Effect } from "effect";
import {
  isPathInsideHome,
  orgIdFromStatePath,
  readJsonObjectFile,
  readJsonObjectFileShared,
  resolveStateHome,
  updateJsonObject,
} from "clawql-core";

export class ApiKeyOrgIndexError extends Data.TaggedError("ApiKeyOrgIndexError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export const ISSUED_API_KEY_ORG_INDEX_REL = "Auth/issued-api-key-orgs.json";

export type IssuedApiKeyOrgIndexEntry = {
  readonly orgId: string | null;
  readonly path: string;
};

type IssuedApiKeyOrgIndexFile = {
  readonly version: 1;
  readonly complete: boolean;
  readonly keys: Record<string, IssuedApiKeyOrgIndexEntry>;
};

function errMsg(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function issuedApiKeyOrgIndexPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveStateHome(env), "Auth", "issued-api-key-orgs.json");
}

function emptyIndex(): IssuedApiKeyOrgIndexFile {
  return { version: 1, complete: false, keys: {} };
}

function parseEntry(value: unknown): IssuedApiKeyOrgIndexEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as { orgId?: unknown; path?: unknown };
  if (typeof rec.path !== "string" || !rec.path.trim()) return null;
  const orgId = typeof rec.orgId === "string" && rec.orgId.trim() ? rec.orgId.trim() : null;
  return { orgId, path: rec.path.trim() };
}

function parseIndex(
  parsed: Record<string, unknown> | null,
  path: string
): IssuedApiKeyOrgIndexFile {
  if (!parsed) return emptyIndex();
  const keys = parsed.keys;
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw new Error(`corrupt API key org index (expected keys object): ${path}`);
  }
  const out: Record<string, IssuedApiKeyOrgIndexEntry> = {};
  for (const [id, value] of Object.entries(keys as Record<string, unknown>)) {
    const entry = parseEntry(value);
    if (entry) out[id] = entry;
  }
  return { version: 1, complete: parsed.complete === true, keys: out };
}

function relativeStorePath(storePath: string, home: string): string | null {
  if (!isPathInsideHome(storePath, home)) return null;
  const rel = relative(resolve(home), resolve(storePath)).split(sep).join("/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

function absoluteStorePath(relOrAbs: string, home: string): string {
  if (isAbsolute(relOrAbs)) return resolve(relOrAbs);
  return resolve(home, relOrAbs);
}

/** Effect: remember which store owns `keyId`. No-op when the store is outside home. */
export function recordIssuedApiKeyOrgEffect(
  keyId: string,
  storePath: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, ApiKeyOrgIndexError> {
  return Effect.tryPromise({
    try: async () => {
      const home = resolveStateHome(env);
      const rel = relativeStorePath(storePath, home);
      if (!rel) return;
      const orgId = orgIdFromStatePath(storePath, home);
      const indexPath = issuedApiKeyOrgIndexPath(env);
      await updateJsonObject(
        indexPath,
        (current) => {
          const index = parseIndex(current, indexPath);
          return {
            version: 1,
            complete: index.complete,
            keys: { ...index.keys, [keyId]: { orgId, path: rel } },
          };
        },
        env
      );
    },
    catch: (cause) =>
      new ApiKeyOrgIndexError({
        reason: `Failed to write API key org index: ${errMsg(cause)}`,
        cause,
      }),
  });
}

/** Effect: drop `keyId` from the index (revoke). */
export function forgetIssuedApiKeyOrgEffect(
  keyId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, ApiKeyOrgIndexError> {
  return Effect.tryPromise({
    try: async () => {
      const indexPath = issuedApiKeyOrgIndexPath(env);
      const current = await readJsonObjectFile(indexPath, env);
      if (!current) return;
      await updateJsonObject(
        indexPath,
        (parsed) => {
          const index = parseIndex(parsed, indexPath);
          if (!(keyId in index.keys)) return index as unknown as Record<string, unknown>;
          const keys = { ...index.keys };
          delete keys[keyId];
          return { version: 1, complete: index.complete, keys };
        },
        env
      );
    },
    catch: (cause) =>
      new ApiKeyOrgIndexError({
        reason: `Failed to update API key org index: ${errMsg(cause)}`,
        cause,
      }),
  });
}

/** Effect: drop every index entry for `orgId` (org deletion). */
export function forgetIssuedApiKeyOrgsByOrgIdEffect(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, ApiKeyOrgIndexError> {
  return Effect.tryPromise({
    try: async () => {
      const needle = orgId.trim();
      if (!needle) return;
      const indexPath = issuedApiKeyOrgIndexPath(env);
      const current = await readJsonObjectFile(indexPath, env);
      if (!current) return;
      await updateJsonObject(
        indexPath,
        (parsed) => {
          const index = parseIndex(parsed, indexPath);
          const keys: Record<string, IssuedApiKeyOrgIndexEntry> = {};
          for (const [id, entry] of Object.entries(index.keys)) {
            if ((entry.orgId ?? "").trim() === needle) continue;
            keys[id] = entry;
          }
          return { version: 1, complete: index.complete, keys };
        },
        env
      );
    },
    catch: (cause) =>
      new ApiKeyOrgIndexError({
        reason: `Failed to purge API key org index: ${errMsg(cause)}`,
        cause,
      }),
  });
}

/** True only after a full rebuild has saved `complete: true`. */
export function issuedApiKeyOrgIndexIsComplete(parsed: Record<string, unknown> | null): boolean {
  return parsed?.complete === true;
}

/**
 * Save a rebuilt index in one update. Entries written while the rebuild ran
 * stay. Keys that were in the index at the start and are gone now stay gone,
 * so a revoke during the rebuild is not undone.
 */
export function commitIssuedApiKeyOrgIndexRebuildEffect(input: {
  readonly scanned: Record<string, IssuedApiKeyOrgIndexEntry>;
  readonly startedIds: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, ApiKeyOrgIndexError> {
  const env = input.env ?? process.env;
  return Effect.tryPromise({
    try: async () => {
      const indexPath = issuedApiKeyOrgIndexPath(env);
      const started = new Set(input.startedIds);
      await updateJsonObject(
        indexPath,
        (current) => {
          const index = parseIndex(current, indexPath);
          const keys: Record<string, IssuedApiKeyOrgIndexEntry> = { ...input.scanned };
          for (const [id, entry] of Object.entries(index.keys)) keys[id] = entry;
          for (const id of started) {
            if (!(id in index.keys)) delete keys[id];
          }
          return { version: 1, complete: true, keys };
        },
        env
      );
    },
    catch: (cause) =>
      new ApiKeyOrgIndexError({
        reason: `Failed to save API key org index: ${errMsg(cause)}`,
        cause,
      }),
  });
}

export type IssuedApiKeyStoreLookup = {
  /** Absolute path of the store that has the key, or `null` when the index has no entry. */
  readonly path: string | null;
  /** False until a full rebuild of the index was saved. A missing entry then proves nothing. */
  readonly complete: boolean;
};

/**
 * Effect: which store has `keyId`. Runs for every request with an issued key, also a made-up
 * one, so it shares the read with other requests and looks at one entry only.
 */
export function findIssuedApiKeyStoreEffect(
  keyId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<IssuedApiKeyStoreLookup, ApiKeyOrgIndexError> {
  return Effect.tryPromise({
    try: async () => {
      const home = resolveStateHome(env);
      const indexPath = issuedApiKeyOrgIndexPath(env);
      const index = await readJsonObjectFileShared(indexPath, env);
      if (!index) return { path: null, complete: false };
      const keys = index.keys;
      if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
        throw new Error(`corrupt API key org index (expected keys object): ${indexPath}`);
      }
      const complete = index.complete === true;
      const entry = Object.hasOwn(keys, keyId)
        ? parseEntry((keys as Record<string, unknown>)[keyId])
        : null;
      if (!entry) return { path: null, complete };
      const path = absoluteStorePath(entry.path, home);
      return { path: isPathInsideHome(path, home) ? path : null, complete };
    },
    catch: (cause) =>
      new ApiKeyOrgIndexError({
        reason: `Failed to read API key org index: ${errMsg(cause)}`,
        cause,
      }),
  });
}

/**
 * Effect: absolute store path for `keyId`, or `null` when the index has no entry.
 * Missing index is a miss, not a scan of every org store.
 */
export function lookupIssuedApiKeyStorePathEffect(
  keyId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string | null, ApiKeyOrgIndexError> {
  return findIssuedApiKeyStoreEffect(keyId, env).pipe(Effect.map((found) => found.path));
}
