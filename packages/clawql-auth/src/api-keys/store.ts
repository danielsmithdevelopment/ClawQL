/**
 * Issued API key registry (enterprise team / org keys).
 * Path is chosen by the host (e.g. `$CLAWQL_HOME/Auth/api-keys.json`).
 * Reads and writes go through the shared JSON helper, which uses Postgres
 * when `CLAWQL_STATE_DATABASE_URL` is set.
 *
 * Effect is the primary surface: {@link IssuedApiKeyStoreService} + {@link createIssuedApiKeyStoreLayer}
 * mirror {@link GatewayAuthService} / {@link IdJagIssuerService}. Mutating operations (issue / revoke /
 * the best-effort `lastUsedAt` touch) share one {@link Effect.Semaphore} permit per store instance so
 * concurrent issue/revoke never clobber the store — an Effect-native replacement for a Promise chain
 * mutex.
 */

import { Context, Data, Effect, Layer, Semaphore } from "effect";
import {
  readJsonObjectFile,
  readJsonObjectFileShared,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import type { Named, OrgId, PrincipalId } from "clawql-gdp";

import {
  AuthFailureReportRef,
  collectAuthFailureEffect,
  emitAuthEventEffect,
  noopAuthEventSink,
  reportGenuineTokenEffect,
  type AuthEvent,
  type AuthEventSink,
} from "../audit/auth-events.js";
import type { AtrClaims, ApiKeyClaimsResolver } from "../gateway.js";
import type { IssuerAuthorized } from "../proofs/issuer-authorized.js";
import {
  formatApiKeySecretEffect,
  generateApiKeyIdEffect,
  generateApiKeySaltEffect,
  generateApiKeySecretPartEffect,
  hashApiKeySecretEffect,
  hashesEqualEffect,
  parseApiKeySecretEffect,
} from "./crypto.js";
import {
  forgetIssuedApiKeyOrgEffect,
  forgetIssuedApiKeyOrgsByOrgIdEffect,
  recordIssuedApiKeyOrgEffect,
} from "./org-index.js";
import type {
  IssueApiKeyInput,
  IssueApiKeyResult,
  IssuedApiKeyRecord,
  IssuedApiKeyStoreFile,
  ValidateApiKeyResult,
} from "./types.js";

export class ApiKeyStoreError extends Data.TaggedError("ApiKeyStoreError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

function emptyStore(): IssuedApiKeyStoreFile {
  return { version: 1, keys: [] };
}

const ISSUED_STORE_READS_KEY = "__clawqlIssuedApiKeyStoresRead";

function issuedApiKeyStoresRead(): Set<string> {
  const g = globalThis as typeof globalThis & { [ISSUED_STORE_READS_KEY]?: Set<string> };
  if (!g[ISSUED_STORE_READS_KEY]) g[ISSUED_STORE_READS_KEY] = new Set();
  return g[ISSUED_STORE_READS_KEY];
}

/** Test helper: how many distinct issued-key stores have been loaded since the last reset. */
export function issuedApiKeyStoreReadCountForTests(): number {
  return issuedApiKeyStoresRead().size;
}

export function resetIssuedApiKeyStoreReadCountForTests(): void {
  issuedApiKeyStoresRead().clear();
}

function errMsg(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Missing → empty; corrupt / wrong shape throws (fail closed — never degrade to empty).
 * Always reads through {@link readJsonObjectFile} so a Postgres write is visible
 * even when an old file is still on disk.
 */
function parseIssuedApiKeyStore(
  parsed: Readonly<Record<string, unknown>> | null,
  path: string
): IssuedApiKeyStoreFile {
  if (!parsed) return emptyStore();
  const file = parsed as unknown as IssuedApiKeyStoreFile;
  if (!Array.isArray(file.keys)) {
    throw new Error(`corrupt API key store (expected keys array): ${path}`);
  }
  return { version: 1, keys: file.keys };
}

async function loadIssuedApiKeyStore(
  path: string,
  env?: NodeJS.ProcessEnv,
  read: typeof readJsonObjectFileShared = readJsonObjectFile
): Promise<IssuedApiKeyStoreFile> {
  issuedApiKeyStoresRead().add(path);
  return parseIssuedApiKeyStore(await read(path, env), path);
}

/** Effect: load the store. Missing → empty; corrupt → {@link ApiKeyStoreError}. */
export function loadIssuedApiKeyStoreEffect(
  path: string,
  env?: NodeJS.ProcessEnv,
  read?: typeof readJsonObjectFileShared
): Effect.Effect<IssuedApiKeyStoreFile, ApiKeyStoreError> {
  return Effect.tryPromise({
    try: () => loadIssuedApiKeyStore(path, env, read),
    catch: (cause) =>
      new ApiKeyStoreError({ reason: `Failed to load API key store: ${errMsg(cause)}`, cause }),
  });
}

/** Effect: atomically persist the store (`0o600` on disk; Postgres row when configured). */
export function saveIssuedApiKeyStoreEffect(
  path: string,
  store: IssuedApiKeyStoreFile,
  env?: NodeJS.ProcessEnv
): Effect.Effect<void, ApiKeyStoreError> {
  return Effect.tryPromise({
    try: () => writeJsonObjectFileAtomic(path, store, { mode: 0o600, env }),
    catch: (cause) =>
      new ApiKeyStoreError({ reason: `Failed to save API key store: ${errMsg(cause)}`, cause }),
  });
}

function mutateIssuedApiKeyStoreEffect(
  path: string,
  change: (store: IssuedApiKeyStoreFile) => IssuedApiKeyStoreFile,
  env?: NodeJS.ProcessEnv
): Effect.Effect<IssuedApiKeyStoreFile, ApiKeyStoreError> {
  return Effect.tryPromise({
    try: async () => {
      const next = await updateJsonObject(
        path,
        (current) => {
          const store = parseIssuedApiKeyStore(current, path);
          return change(store) as unknown as Record<string, unknown>;
        },
        env
      );
      return parseIssuedApiKeyStore(next, path);
    },
    catch: (cause) =>
      new ApiKeyStoreError({ reason: `Failed to save API key store: ${errMsg(cause)}`, cause }),
  });
}

function emitEffect(sink: AuthEventSink, event: AuthEvent): Effect.Effect<void> {
  return emitAuthEventEffect(sink, event);
}

export type IssuedApiKeyStoreOptions = {
  path: string;
  eventSink?: AuthEventSink;
  /** Clock for tests. */
  now?: () => Date;
  /** Environment that selects file or Postgres state. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
};

/**
 * Mutex-serialized mutations (single-permit `Effect.Semaphore`) so concurrent issue/revoke
 * don't clobber the JSON file.
 */
export class IssuedApiKeyStore {
  private readonly lock = Semaphore.makeUnsafe(1);
  private readonly now: () => Date;
  private readonly eventSink: AuthEventSink;

  constructor(private readonly options: IssuedApiKeyStoreOptions) {
    this.now = options.now ?? (() => new Date());
    this.eventSink = options.eventSink ?? noopAuthEventSink;
  }

  get path(): string {
    return this.options.path;
  }

  private mutate(
    change: (store: IssuedApiKeyStoreFile) => IssuedApiKeyStoreFile,
    env = this.options.env
  ): Effect.Effect<IssuedApiKeyStoreFile, ApiKeyStoreError> {
    return mutateIssuedApiKeyStoreEffect(this.options.path, change, env);
  }

  private withLock<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return this.lock.withPermits(1)(effect);
  }

  /** Fire an audit event on a detached daemon fiber — keeps callers (esp. sync-run `validate`) non-blocking. */
  private notify(event: AuthEvent): Effect.Effect<void> {
    const save = emitEffect(this.eventSink, event).pipe(Effect.catch(() => Effect.void));
    return Effect.gen(function* () {
      if (yield* collectAuthFailureEffect(event)) return;
      yield* Effect.forkDetach(save);
    });
  }

  load(): Effect.Effect<IssuedApiKeyStoreFile, ApiKeyStoreError> {
    return loadIssuedApiKeyStoreEffect(this.options.path, this.options.env);
  }

  findById(id: string): Effect.Effect<IssuedApiKeyRecord | undefined, ApiKeyStoreError> {
    return this.load().pipe(Effect.map((store) => store.keys.find((k) => k.id === id)));
  }

  listActive(filter?: {
    orgId?: string;
    teamId?: string;
  }): Effect.Effect<IssuedApiKeyRecord[], ApiKeyStoreError> {
    return this.load().pipe(
      Effect.map((store) => {
        const nowMs = this.now().getTime();
        return store.keys.filter((k) => {
          if (k.revokedAt) return false;
          if (k.expiresAt && Date.parse(k.expiresAt) <= nowMs) return false;
          if (filter?.orgId && k.orgId !== filter.orgId) return false;
          if (filter?.teamId && k.teamId !== filter.teamId) return false;
          return true;
        });
      })
    );
  }

  issue(input: IssueApiKeyInput): Effect.Effect<IssueApiKeyResult, ApiKeyStoreError> {
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        const id = yield* generateApiKeyIdEffect();
        const salt = yield* generateApiKeySaltEffect();
        const secretPart = yield* generateApiKeySecretPartEffect();
        const secret = yield* formatApiKeySecretEffect(id, secretPart);
        const secretHash = yield* hashApiKeySecretEffect(salt, secret);
        const expiresAt =
          input.expiresAt === undefined
            ? undefined
            : typeof input.expiresAt === "string"
              ? input.expiresAt
              : input.expiresAt.toISOString();

        const record: IssuedApiKeyRecord = {
          id,
          salt,
          secretHash,
          subjectId: input.subjectId.trim(),
          role: (input.role ?? "operator").trim(),
          scope: input.scope?.length ? [...input.scope] : ["execute", "search", "memory"],
          orgId: input.orgId?.trim() || undefined,
          teamId: input.teamId?.trim() || undefined,
          label: input.label?.trim() || undefined,
          aiProvider: input.aiProvider?.trim() || undefined,
          ownerUserId: input.ownerUserId?.trim() || undefined,
          createdAt: this.now().toISOString(),
          expiresAt,
        };

        yield* this.mutate((store) => ({
          version: 1,
          keys: [...store.keys, record],
        }));

        yield* recordIssuedApiKeyOrgEffect(record.id, this.options.path, this.options.env).pipe(
          Effect.mapError(
            (cause) =>
              new ApiKeyStoreError({
                reason: cause.reason,
                cause,
              })
          )
        );

        yield* emitEffect(this.eventSink, {
          type: "API_KEY_ISSUED",
          keyId: record.id,
          orgId: record.orgId,
          teamId: record.teamId,
          subjectId: record.subjectId,
          role: record.role,
          scope: record.scope,
          timestamp: record.createdAt,
        });

        return { record, secret };
      })
    );
  }

  /**
   * Validate a presented secret. Never fails — invalid presented secrets resolve to an
   * `{ ok: false, reason }` result, matching the pre-Effect API. The audit emit and
   * `lastUsedAt` touch run on a detached daemon fiber (`notify` / forked `touchLastUsed`).
   * The store load is asynchronous so Postgres can answer after a write.
   */
  validate(presented: string): Effect.Effect<ValidateApiKeyResult> {
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* parseApiKeySecretEffect(presented);
      if (!parsed) {
        yield* this.notify({
          type: "API_KEY_INVALID",
          reason: "bad_format",
          timestamp: this.now().toISOString(),
        });
        return { ok: false, reason: "bad_format" } as const;
      }

      const loaded = yield* loadIssuedApiKeyStoreEffect(
        this.options.path,
        this.options.env,
        readJsonObjectFileShared
      ).pipe(Effect.result);
      if (loaded._tag === "Failure") {
        yield* this.notify({
          type: "API_KEY_INVALID",
          reason: "store_unavailable",
          keyId: parsed.id,
          timestamp: this.now().toISOString(),
        });
        return { ok: false, reason: "store_unavailable", keyId: parsed.id } as const;
      }
      const store = loaded.success;
      const record = store.keys.find((k) => k.id === parsed.id);
      if (!record) {
        yield* this.notify({
          type: "API_KEY_INVALID",
          reason: "not_found",
          keyId: parsed.id,
          timestamp: this.now().toISOString(),
        });
        return { ok: false, reason: "not_found", keyId: parsed.id } as const;
      }

      const hash = yield* hashApiKeySecretEffect(record.salt, parsed.raw);
      const matches = yield* hashesEqualEffect(hash, record.secretHash);
      const expired =
        record.expiresAt !== undefined && Date.parse(record.expiresAt) <= this.now().getTime();
      if (matches && (record.revokedAt || expired)) yield* reportGenuineTokenEffect;

      if (record.revokedAt) {
        yield* this.notify({
          type: "API_KEY_INVALID",
          reason: "revoked",
          keyId: record.id,
          timestamp: this.now().toISOString(),
        });
        return { ok: false, reason: "revoked", keyId: record.id } as const;
      }

      if (expired) {
        yield* this.notify({
          type: "API_KEY_INVALID",
          reason: "expired",
          keyId: record.id,
          timestamp: this.now().toISOString(),
        });
        return { ok: false, reason: "expired", keyId: record.id } as const;
      }

      if (!matches) {
        yield* this.notify({
          type: "API_KEY_INVALID",
          reason: "hash_mismatch",
          keyId: record.id,
          timestamp: this.now().toISOString(),
        });
        return { ok: false, reason: "hash_mismatch", keyId: record.id } as const;
      }

      yield* Effect.forkDetach(this.touchLastUsed(record.id).pipe(Effect.catch(() => Effect.void)));
      yield* this.notify({
        type: "API_KEY_USED",
        keyId: record.id,
        orgId: record.orgId,
        teamId: record.teamId,
        subjectId: record.subjectId,
        timestamp: this.now().toISOString(),
      });

      return { ok: true, record } as const;
    });
  }

  /** Best-effort `lastUsedAt` update — fire-and-forget from {@link validate}, mutex-serialized. */
  private touchLastUsed(keyId: string): Effect.Effect<void, ApiKeyStoreError> {
    // Runs after the caller moved on, so keep the environment the key was checked in.
    const env = { ...(this.options.env ?? process.env) };
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        yield* this.mutate((store) => {
          const key = store.keys.find((k) => k.id === keyId);
          if (!key) return store;
          return {
            version: 1,
            keys: store.keys.map((k) =>
              k.id === keyId ? { ...k, lastUsedAt: this.now().toISOString() } : k
            ),
          };
        }, env);
      })
    );
  }

  revoke(keyId: string): Effect.Effect<IssuedApiKeyRecord | null, ApiKeyStoreError> {
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        const before = yield* loadIssuedApiKeyStoreEffect(this.options.path, this.options.env);
        const existing = before.keys.find((k) => k.id === keyId);
        if (!existing) return null;
        if (existing.revokedAt) return existing;
        const next = yield* this.mutate((current) => {
          const key = current.keys.find((k) => k.id === keyId);
          if (!key || key.revokedAt) return current;
          const revoked: IssuedApiKeyRecord = { ...key, revokedAt: this.now().toISOString() };
          return {
            version: 1,
            keys: current.keys.map((k) => (k.id === keyId ? revoked : k)),
          };
        });
        const revoked = next.keys.find((k) => k.id === keyId) ?? null;
        if (revoked?.revokedAt && !existing.revokedAt) {
          yield* forgetIssuedApiKeyOrgEffect(revoked.id, this.options.env).pipe(
            Effect.mapError(
              (cause) =>
                new ApiKeyStoreError({
                  reason: cause.reason,
                  cause,
                })
            )
          );
          yield* emitEffect(this.eventSink, {
            type: "API_KEY_REVOKED",
            keyId: revoked.id,
            orgId: revoked.orgId,
            teamId: revoked.teamId,
            timestamp: revoked.revokedAt,
          });
        }
        return revoked;
      })
    );
  }

  /**
   * Hard-remove every key record for an org (after revoke on destroy).
   * Leaves no orgId residue in the shared Auth/api-keys.json store.
   */
  purgeByOrgId(orgId: string): Effect.Effect<number, ApiKeyStoreError> {
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        const needle = orgId.trim();
        if (!needle) return 0;
        let removed = 0;
        yield* this.mutate((store) => {
          const keys = store.keys.filter((k) => (k.orgId ?? "").trim() !== needle);
          removed = store.keys.length - keys.length;
          return { version: 1, keys };
        });
        yield* forgetIssuedApiKeyOrgsByOrgIdEffect(needle, this.options.env).pipe(
          Effect.mapError(
            (cause) =>
              new ApiKeyStoreError({
                reason: cause.reason,
                cause,
              })
          )
        );
        return removed;
      })
    );
  }

  /** Map a valid record to gateway ATR claims. */
  toAtrClaims(record: IssuedApiKeyRecord): AtrClaims {
    return {
      sub: record.subjectId,
      role: record.role,
      scope: [...record.scope],
      tenantId: record.orgId,
      orgId: record.orgId,
      virtualKeyId: record.id,
      ...(record.aiProvider?.trim() ? { aiProvider: record.aiProvider.trim() } : {}),
      ...(record.ownerUserId?.trim() ? { ownerUserId: record.ownerUserId.trim() } : {}),
    };
  }

  /** Admin-only: set or clear the recorded AI provider. Does not rotate the secret. */
  setAiProvider(
    keyId: string,
    aiProvider: string | null
  ): Effect.Effect<IssuedApiKeyRecord | null, ApiKeyStoreError> {
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        const next = yield* this.mutate((current) => {
          const key = current.keys.find((k) => k.id === keyId);
          if (!key || key.revokedAt) return current;
          const provider = aiProvider?.trim() || undefined;
          const updated: IssuedApiKeyRecord = { ...key, aiProvider: provider };
          return {
            version: 1,
            keys: current.keys.map((k) => (k.id === keyId ? updated : k)),
          };
        });
        const updated = next.keys.find((k) => k.id === keyId);
        if (!updated || updated.revokedAt) return null;
        return updated;
      })
    );
  }

  /**
   * Async {@link ApiKeyClaimsResolver} for gateway `apiKey` mode.
   * Returns `null` when the presented string is not an issued `cqk_` key
   * (so static `CLAWQL_API_KEY` / other resolvers can still match).
   */
  asClaimsResolver(): ApiKeyClaimsResolver {
    return async (presented, _headers, report) => {
      const parsed = await Effect.runPromise(parseApiKeySecretEffect(presented));
      if (!parsed) return null;
      const result = await Effect.runPromise(
        this.validate(presented).pipe(Effect.provideService(AuthFailureReportRef, report))
      );
      if (!result.ok) {
        if (result.reason === "store_unavailable") {
          throw new Error("Issued API key store unavailable");
        }
        return { ok: false, error: `Issued API key rejected: ${result.reason}` };
      }
      return { ok: true, claims: this.toAtrClaims(result.record) };
    };
  }
}

export function createIssuedApiKeyStore(options: IssuedApiKeyStoreOptions): IssuedApiKeyStore {
  return new IssuedApiKeyStore(options);
}

export class IssuedApiKeyStoreService extends Context.Service<
  IssuedApiKeyStoreService,
  {
    readonly path: string;
    readonly load: () => Effect.Effect<IssuedApiKeyStoreFile, ApiKeyStoreError>;
    readonly findById: (
      id: string
    ) => Effect.Effect<IssuedApiKeyRecord | undefined, ApiKeyStoreError>;
    readonly listActive: (filter?: {
      orgId?: string;
      teamId?: string;
    }) => Effect.Effect<IssuedApiKeyRecord[], ApiKeyStoreError>;
    readonly issue: (input: IssueApiKeyInput) => Effect.Effect<IssueApiKeyResult, ApiKeyStoreError>;
    readonly validate: (presented: string) => Effect.Effect<ValidateApiKeyResult>;
    readonly revoke: (keyId: string) => Effect.Effect<IssuedApiKeyRecord | null, ApiKeyStoreError>;
    readonly setAiProvider: (
      keyId: string,
      aiProvider: string | null
    ) => Effect.Effect<IssuedApiKeyRecord | null, ApiKeyStoreError>;
    readonly purgeByOrgId: (orgId: string) => Effect.Effect<number, ApiKeyStoreError>;
    readonly toAtrClaims: (record: IssuedApiKeyRecord) => AtrClaims;
    readonly asClaimsResolver: () => ApiKeyClaimsResolver;
  }
>()("clawql/IssuedApiKeyStoreService") {}

export function issuedApiKeyStoreServiceFromStore(
  store: IssuedApiKeyStore
): Context.Service.Shape<typeof IssuedApiKeyStoreService> {
  return IssuedApiKeyStoreService.of({
    path: store.path,
    load: () => store.load(),
    findById: (id) => store.findById(id),
    listActive: (filter) => store.listActive(filter),
    issue: (input) => store.issue(input),
    validate: (presented) => store.validate(presented),
    revoke: (keyId) => store.revoke(keyId),
    setAiProvider: (keyId, aiProvider) => store.setAiProvider(keyId, aiProvider),
    purgeByOrgId: (orgId) => store.purgeByOrgId(orgId),
    toAtrClaims: (record) => store.toAtrClaims(record),
    asClaimsResolver: () => store.asClaimsResolver(),
  });
}

/** Build an isolated issued-API-key store service layer for a given path (mirrors `createIdJagIssuerLayer`). */
export function createIssuedApiKeyStoreLayer(
  options: IssuedApiKeyStoreOptions
): Layer.Layer<IssuedApiKeyStoreService> {
  return Layer.succeed(
    IssuedApiKeyStoreService,
    issuedApiKeyStoreServiceFromStore(createIssuedApiKeyStore(options))
  );
}

/** Effect helper kept for call sites holding a store instance directly (thin pass-through). */
export function issueApiKeyEffect(
  store: IssuedApiKeyStore,
  input: IssueApiKeyInput
): Effect.Effect<IssueApiKeyResult, ApiKeyStoreError> {
  return store.issue(input);
}

/** Minimal issue surface (store instance or IssuedApiKeyStoreService). */
export type ApiKeyIssueSurface = {
  readonly issue: (input: IssueApiKeyInput) => Effect.Effect<IssueApiKeyResult, ApiKeyStoreError>;
};

/**
 * Sensitive: issue an API key for an org. Demands IssuerAuthorized about the
 * exact named issuer + org (gdp-ts). `org.value` must equal `input.orgId`.
 */
export function issueApiKeyWithProofEffect<I, O>(
  store: ApiKeyIssueSurface,
  issuer: Named<I, PrincipalId>,
  org: Named<O, OrgId>,
  _proof: IssuerAuthorized<I, O>,
  input: IssueApiKeyInput
): Effect.Effect<IssueApiKeyResult, ApiKeyStoreError> {
  return Effect.gen(function* () {
    const orgId = input.orgId?.trim() ?? "";
    if (!orgId || org.value !== orgId) {
      return yield* Effect.fail(
        new ApiKeyStoreError({
          reason: "Named org does not match issueApiKey orgId",
        })
      );
    }
    if (issuer.value !== input.subjectId.trim()) {
      return yield* Effect.fail(
        new ApiKeyStoreError({
          reason: "Named issuer does not match issueApiKey subjectId",
        })
      );
    }
    return yield* store.issue(input);
  });
}

/** Effect helper: validate and fail with {@link ApiKeyStoreError} when the key is not ok. */
export function validateApiKeyEffect(
  store: IssuedApiKeyStore,
  presented: string
): Effect.Effect<IssuedApiKeyRecord, ApiKeyStoreError> {
  return store
    .validate(presented)
    .pipe(
      Effect.flatMap((result) =>
        result.ok
          ? Effect.succeed(result.record)
          : Effect.fail(new ApiKeyStoreError({ reason: `API key invalid: ${result.reason}` }))
      )
    );
}
