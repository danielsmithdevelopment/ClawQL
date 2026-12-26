/**
 * Encrypted, single-read store for runner `control.result` responses (T42).
 *
 * Each result is stored in `Dashboard/agent-chat-control-results/<requestId>.json`
 * (Postgres-allowlisted so Server A can dispatch and Server B can receive).
 * Payloads and errors are encrypted with `encryptConnectionSecret` using
 * org + requestId AAD so plaintext file contents never enter JSON or Postgres.
 * Each result is atomically deleted once read via `takeJsonObjectFile`, and
 * unread results expire and are swept after 5 minutes (`RUNNER_CONTROL_RESULT_TTL_MS`).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { isSafeControlRequestId } from "clawql-agents";
import {
  CONNECTION_SECRETS_ENC_PREFIX,
  agentSessionOrgAad,
  decryptConnectionSecret,
  deleteExpiredPostgresJsonObjectsByPrefix,
  deleteJsonObjectFile,
  encryptConnectionSecret,
  listPostgresJsonStatePaths,
  orgIdFromStatePath,
  readJsonObjectFile,
  relativeStatePath,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  takeJsonObjectFile,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_CONTROL_RESULT_KIND = "agent-chat-control-result";
export const RUNNER_CONTROL_RESULT_TTL_MS = 5 * 60_000;

export type ControlResultRow = {
  readonly requestId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly at: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly payloadJson: string | null;
};

type EncryptedControlResultEnvelope = {
  readonly version: 1;
  readonly kind: typeof AGENT_CHAT_CONTROL_RESULT_KIND;
  readonly requestId: string;
  readonly runnerId: string;
  readonly at: string;
  readonly expiresAt: string;
  readonly encryptedResult: string;
};

type DecryptedControlResultSecret = {
  readonly runnerId: string;
  readonly sessionId: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly payloadJson: string | null;
};

function controlResultAad(
  orgId: string | null | undefined,
  requestId: string
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `agent-chat-control-result:${requestId}`,
  };
}

function assertSafeRequestId(requestId: string): string {
  const id = requestId.trim();
  if (!id || !isSafeControlRequestId(id)) {
    throw new Error(`Invalid control request id: ${id || "(empty)"}`);
  }
  return id;
}

const controlResultsDirPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-chat-control-results"],
    env: input.env,
  }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));

const controlResultPathEffect = (input: {
  readonly orgId: string;
  readonly requestId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const requestId = yield* Effect.try({
      try: () => assertSafeRequestId(input.requestId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-control-results", `${requestId}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });

function isExpiredTimestamp(expiresAt: unknown, nowMs: number): boolean {
  if (typeof expiresAt !== "string") return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return true;
  return parsed <= nowMs;
}

/**
 * Delete unread control results for `orgId` whose `expiresAt` is at or before `now`.
 * Works for both Postgres (`clawql_state`) and local file storage.
 */
export const deleteExpiredControlResultsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const dirPath = yield* controlResultsDirPathEffect({ orgId: input.orgId, env });
    const probePath = join(dirPath, "probe.json");
    if (shouldUsePostgresJsonState(probePath, env)) {
      const home = resolveStateHome(env);
      const prefix = `${relativeStatePath(dirPath, home)}/`;
      const stateOrgId = orgIdFromStatePath(probePath, home);
      return yield* Effect.tryPromise({
        try: () =>
          deleteExpiredPostgresJsonObjectsByPrefix({
            orgId: stateOrgId,
            pathPrefix: prefix,
            nowIso: now.toISOString(),
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
    return yield* Effect.tryPromise({
      try: async () => {
        let names: string[];
        try {
          names = await readdir(dirPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
          throw err;
        }
        let deleted = 0;
        const nowMs = now.getTime();
        for (const name of names) {
          if (!name.endsWith(".json")) continue;
          const filePath = join(dirPath, name);
          let row: Record<string, unknown> | null;
          try {
            row = await readJsonObjectFile(filePath, env);
          } catch {
            continue;
          }
          if (!row) continue;
          const expired =
            typeof row.expiresAt === "string"
              ? isExpiredTimestamp(row.expiresAt, nowMs)
              : typeof row.at === "string" &&
                Number.isFinite(Date.parse(row.at)) &&
                Date.parse(row.at) + RUNNER_CONTROL_RESULT_TTL_MS <= nowMs;
          if (!expired) continue;
          if (await deleteJsonObjectFile(filePath, env)) deleted += 1;
        }
        return deleted;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

const CONTROL_RESULT_STATE_PATH_RE =
  /^(?:orgs\/([^/]+)\/)?Dashboard\/agent-chat-control-results\/[^/]+\.json$/;

/**
 * Sweep expired (>5 min) unread control results across all orgs (or one org).
 * Designed for the regular background sweeper: performs zero Postgres writes
 * when no control-result rows exist.
 */
export const sweepExpiredControlResultsEffect = (input?: {
  readonly orgId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const now = input?.now ?? new Date();
    const filterOrg = input?.orgId?.trim();
    if (filterOrg) {
      return yield* deleteExpiredControlResultsEffect({ orgId: filterOrg, env, now });
    }
    if (stateDatabaseUrl(env) && stateSystemDatabaseUrl(env)) {
      const paths = yield* Effect.tryPromise({
        try: () => listPostgresJsonStatePaths(env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const orgs = new Set<string>();
      for (const rel of paths) {
        const match = CONTROL_RESULT_STATE_PATH_RE.exec(rel);
        if (!match) continue;
        orgs.add(match[1] ?? "");
      }
      let deleted = 0;
      for (const org of orgs) {
        if (org) {
          deleted += yield* deleteExpiredControlResultsEffect({ orgId: org, env, now }).pipe(
            Effect.orElseSucceed(() => 0)
          );
        } else {
          deleted += yield* Effect.tryPromise({
            try: () =>
              deleteExpiredPostgresJsonObjectsByPrefix({
                orgId: null,
                pathPrefix: "Dashboard/agent-chat-control-results/",
                nowIso: now.toISOString(),
                env,
              }),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }).pipe(Effect.orElseSucceed(() => 0));
        }
      }
      return deleted;
    }

    // Local file mode: sweep host home and any org homes under `<CLAWQL_HOME>/orgs/`.
    const home = resolveStateHome(env);
    let deleted = 0;
    const hostDir = join(home, "Dashboard", "agent-chat-control-results");
    deleted += yield* Effect.tryPromise({
      try: async () => {
        let names: string[];
        try {
          names = await readdir(hostDir);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
          throw err;
        }
        let removed = 0;
        const nowMs = now.getTime();
        for (const name of names) {
          if (!name.endsWith(".json")) continue;
          const filePath = join(hostDir, name);
          const row = await readJsonObjectFile(filePath, env).catch(() => null);
          if (!row) continue;
          const expired =
            typeof row.expiresAt === "string"
              ? isExpiredTimestamp(row.expiresAt, nowMs)
              : typeof row.at === "string" &&
                Number.isFinite(Date.parse(row.at)) &&
                Date.parse(row.at) + RUNNER_CONTROL_RESULT_TTL_MS <= nowMs;
          if (!expired) continue;
          if (await deleteJsonObjectFile(filePath, env)) removed += 1;
        }
        return removed;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orElseSucceed(() => 0));

    const orgNames = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await readdir(join(home, "orgs"));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
          throw err;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orElseSucceed(() => [] as string[]));
    for (const org of orgNames) {
      deleted += yield* deleteExpiredControlResultsEffect({ orgId: org, env, now }).pipe(
        Effect.orElseSucceed(() => 0)
      );
    }
    return deleted;
  });

export const rememberRunnerControlResultEffect = (input: {
  readonly orgId: string;
  readonly row: ControlResultRow;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly ttlMs?: number;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const ttlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : RUNNER_CONTROL_RESULT_TTL_MS;
    const requestId = yield* Effect.try({
      try: () => assertSafeRequestId(input.row.requestId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const runnerId = input.row.runnerId.trim();
    if (!runnerId) {
      return yield* Effect.fail(new Error("runnerId is required to store a control result."));
    }
    const path = yield* controlResultPathEffect({
      orgId: input.orgId,
      requestId,
      env,
    });
    const secretBody: DecryptedControlResultSecret = {
      runnerId,
      sessionId: input.row.sessionId,
      ok: input.row.ok,
      error: input.row.error,
      payloadJson: input.row.payloadJson,
    };
    const encryptedResult = yield* Effect.try({
      try: () =>
        encryptConnectionSecret(
          JSON.stringify(secretBody),
          env,
          controlResultAad(input.orgId, requestId)
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const record: EncryptedControlResultEnvelope = {
      version: 1,
      kind: AGENT_CHAT_CONTROL_RESULT_KIND,
      requestId,
      runnerId,
      at: input.row.at,
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      encryptedResult,
    };
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, record, { env }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    // Opportunistically sweep expired unread results so stale rows never accumulate.
    yield* deleteExpiredControlResultsEffect({
      orgId: input.orgId,
      env,
      now,
    }).pipe(Effect.orElseSucceed(() => 0));
  });

/**
 * Atomically read, delete, and decrypt a single runner control result.
 * Returns `null` when absent, already consumed, or expired.
 */
export const takeRunnerControlResultEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly requestId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<ControlResultRow | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const requestId = yield* Effect.try({
      try: () => assertSafeRequestId(input.requestId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const path = yield* controlResultPathEffect({
      orgId: input.orgId,
      requestId,
      env,
    });
    const raw = yield* Effect.tryPromise({
      try: () => takeJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!raw) return null;
    if (isExpiredTimestamp(raw.expiresAt, now.getTime())) {
      return null;
    }
    if (
      raw.kind !== AGENT_CHAT_CONTROL_RESULT_KIND ||
      raw.requestId !== requestId ||
      typeof raw.encryptedResult !== "string" ||
      !raw.encryptedResult.startsWith(CONNECTION_SECRETS_ENC_PREFIX)
    ) {
      return yield* Effect.fail(new Error(`Corrupt control result row: ${requestId}`));
    }
    const decrypted = yield* Effect.try({
      try: () => {
        const plain = decryptConnectionSecret(
          raw.encryptedResult as string,
          env,
          controlResultAad(input.orgId, requestId)
        );
        const parsed = JSON.parse(plain) as Partial<DecryptedControlResultSecret>;
        if (!parsed || typeof parsed !== "object" || typeof parsed.ok !== "boolean") {
          throw new Error(`Corrupt control result payload: ${requestId}`);
        }
        return parsed as DecryptedControlResultSecret;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (decrypted.runnerId !== input.runnerId.trim()) {
      return yield* Effect.fail(new Error("Control result runner does not match."));
    }
    return {
      requestId,
      runnerId: decrypted.runnerId,
      sessionId: decrypted.sessionId,
      at: typeof raw.at === "string" ? raw.at : new Date().toISOString(),
      ok: decrypted.ok,
      error: typeof decrypted.error === "string" ? decrypted.error : null,
      payloadJson: typeof decrypted.payloadJson === "string" ? decrypted.payloadJson : null,
    };
  });
