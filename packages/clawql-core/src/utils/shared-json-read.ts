/**
 * Reading one JSON object for many requests at the same time.
 *
 * Every request with a token reads the key stores. With one database transaction each,
 * a burst of requests fills the connection pool and everybody waits behind it.
 */

import { readJsonObjectFile } from "./atomic-json-file.js";
import {
  readPostgresJsonObjectIfChanged,
  resolveStateNamespace,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  type PostgresJsonSnapshot,
} from "./postgres-json-state.js";

type JsonObject = Readonly<Record<string, unknown>>;
type SharedRead = { current: Promise<JsonObject | null>; next: Promise<JsonObject | null> | null };

const reads = new Map<string, SharedRead>();
/** The last body per row, so that an unchanged one is neither sent nor parsed again. */
const snapshots = new Map<string, PostgresJsonSnapshot>();
const MAX_SNAPSHOTS = 500;

async function readOnce(
  key: string,
  path: string,
  env: NodeJS.ProcessEnv
): Promise<JsonObject | null> {
  if (!shouldUsePostgresJsonState(path, env)) return readJsonObjectFile(path, env);
  const snapshot = await readPostgresJsonObjectIfChanged(path, snapshots.get(key), env);
  snapshots.delete(key);
  if (!snapshot) return null;
  if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
  snapshots.set(key, snapshot);
  return snapshot.body;
}

/**
 * Like `readJsonObjectFile`, but callers that wait at the same time share one read. A
 * read that has already started is not shared: it may have missed a change that was saved
 * before this call. So a revoked key is refused as soon as the revocation is saved.
 *
 * The object is shared too. Do not change it.
 */
export function readJsonObjectFileShared(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<JsonObject | null> {
  const key = `${stateDatabaseUrl(env) ?? ""}\n${resolveStateNamespace(env)}\n${path}`;
  const start = (): Promise<JsonObject | null> => {
    const current = readOnce(key, path, env).finally(() => {
      const latest = reads.get(key);
      if (latest?.current === current && !latest.next) reads.delete(key);
    });
    return current;
  };
  const read = reads.get(key);
  if (read) {
    read.next ??= read.current
      .catch(() => undefined)
      .then(() => {
        read.current = start();
        read.next = null;
        return read.current;
      });
    return read.next;
  }
  const current = start();
  reads.set(key, { current, next: null });
  return current;
}
