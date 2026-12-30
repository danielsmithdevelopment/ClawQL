/**
 * Support "view as / log in as" for managed console.
 * Owner/Admin only. Every start/stop is prepended to the managed audit feed
 * and append-only JSONL under the org-scoped home (durable across reloads).
 *
 * Per-company crypto-shredding (T35-5):
 * - Both `Dashboard/managed-audit-runtime.json` and `support-impersonation-audit.jsonl`
 *   encrypt actor/target/reason/outcome fields with the org's Vault AES-256-GCM
 *   audit key so destroying the org key renders archived copies unreadable.
 * - Fixed action names (`support.impersonation.start`, `support.impersonation.stop`)
 *   never embed target emails or free text.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  AUDIT_CRYPTO_VERSION,
  assertAuditActionName,
  decryptAuditDetails,
  emitAuditCryptoCriticalAlert,
  encryptAuditDetails,
  getOrCreateOrgAuditKeyEffect,
  isEncryptedAuditDetailsEnvelope,
  orgIdFromStatePath,
  readJsonObjectFile,
  readOrgAuditKeyEffect,
  readOrgAuditKeyStatusEffect,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  updateJsonObject,
  type AuditActionName,
  type EncryptedAuditDetailsEnvelope,
  type OrgAuditKeyReadResult,
} from "clawql-core";
import { Effect, Ref } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type SupportImpersonation = {
  readonly id: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly actorEmail: string;
  readonly actorRole: string;
  readonly targetUserId: string;
  readonly targetEmail: string;
  readonly targetDisplayName: string;
  readonly reason: string;
  readonly startedAt: string;
  readonly endedAt?: string;
};

export type ManagedAuditRuntimeEntry = {
  readonly id: string;
  /** Session org that owns this entry — required for multi-tenant list isolation. */
  readonly orgId: string;
  readonly time: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly noteId?: string;
  readonly target?: string;
  readonly privateOwnerUserId?: string;
  readonly privateItem?: boolean;
  readonly details?: Record<string, unknown>;
};

type StoredEncryptedRuntimeEntry = {
  readonly id: string;
  readonly entryId: string;
  readonly orgId: string;
  readonly time: string;
  readonly action: AuditActionName;
  readonly tone: "ok" | "warn" | "danger";
  readonly cryptoVersion: typeof AUDIT_CRYPTO_VERSION;
  readonly encryptedDetails: EncryptedAuditDetailsEnvelope;
};

const activeByActorRef = Ref.makeUnsafe<Map<string, SupportImpersonation>>(new Map());
const historyRef = Ref.makeUnsafe<SupportImpersonation[]>([]);
/** Per-org runtime audit feeds (impersonation, passkey enroll, …). */
const auditRuntimeByOrgRef = Ref.makeUnsafe<Map<string, ManagedAuditRuntimeEntry[]>>(new Map());

const IMPERSONATION_STATE_SEGMENTS = ["Dashboard", "support-impersonation.json"] as const;
const MANAGED_AUDIT_RUNTIME_SEGMENTS = ["Dashboard", "managed-audit-runtime.json"] as const;

type ImpersonationStateFile = {
  readonly activeByActor: Record<string, SupportImpersonation>;
  readonly history: SupportImpersonation[];
};

export type DurableImpersonationAuditRecord = Record<string, unknown> & {
  readonly writtenAt: string;
  readonly contentHash?: string;
  readonly hash?: string;
  readonly prev_hash?: string;
  readonly seq?: number;
  readonly cryptoVersion?: typeof AUDIT_CRYPTO_VERSION;
  readonly encryptedDetails?: EncryptedAuditDetailsEnvelope;
};

function canUsePostgresStore(storePath: string, env: NodeJS.ProcessEnv): boolean {
  if (!shouldUsePostgresJsonState(storePath, env)) return false;
  const orgId = orgIdFromStatePath(storePath, resolveStateHome(env));
  return orgId !== null || Boolean(stateSystemDatabaseUrl(env));
}

function asImpersonationStateFile(raw: Record<string, unknown> | null): ImpersonationStateFile {
  const activeRaw =
    raw?.activeByActor && typeof raw.activeByActor === "object" && !Array.isArray(raw.activeByActor)
      ? (raw.activeByActor as Record<string, SupportImpersonation>)
      : {};
  const history = Array.isArray(raw?.history) ? (raw.history as SupportImpersonation[]) : [];
  return { activeByActor: { ...activeRaw }, history };
}

function isStoredEncryptedRuntimeEntry(value: unknown): value is StoredEncryptedRuntimeEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.cryptoVersion === AUDIT_CRYPTO_VERSION &&
    typeof rec.id === "string" &&
    typeof rec.orgId === "string" &&
    typeof rec.action === "string" &&
    isEncryptedAuditDetailsEnvelope(rec.encryptedDetails)
  );
}

function hydrateStoredRuntimeEntries(
  raw: Record<string, unknown> | null,
  keyStatus: OrgAuditKeyReadResult
): ManagedAuditRuntimeEntry[] {
  if (!Array.isArray(raw?.entries)) return [];
  const out: ManagedAuditRuntimeEntry[] = [];
  for (const item of raw.entries) {
    if (isStoredEncryptedRuntimeEntry(item)) {
      if (keyStatus.status === "available") {
        try {
          const dec = decryptAuditDetails<Record<string, unknown>>(
            item.encryptedDetails,
            keyStatus.key,
            {
              entryId: item.entryId || item.id,
              orgId: item.orgId,
              action: item.action,
            }
          );
          out.push({
            id: item.id,
            orgId: item.orgId,
            time: item.time,
            actor: typeof dec.actor === "string" ? dec.actor : "",
            action: item.action,
            outcome: typeof dec.outcome === "string" ? dec.outcome : "",
            tone: item.tone,
            noteId: typeof dec.noteId === "string" ? dec.noteId : undefined,
            target: typeof dec.target === "string" ? dec.target : undefined,
            privateOwnerUserId:
              typeof dec.privateOwnerUserId === "string" ? dec.privateOwnerUserId : undefined,
            privateItem: dec.privateItem === true ? true : undefined,
            details:
              dec.details && typeof dec.details === "object"
                ? (dec.details as Record<string, unknown>)
                : undefined,
          });
          continue;
        } catch {
          // Key EXISTS for a live company yet decryption failed — never mislabel as "Key destroyed".
          emitAuditCryptoCriticalAlert({
            event: "audit_entry_decryption_failed",
            orgId: item.orgId,
            secretKind: "audit-key",
            detail: `Failed to decrypt runtime audit entry ${item.id} for org ${item.orgId} even though org audit key exists`,
          });
          out.push({
            id: item.id,
            orgId: item.orgId,
            time: item.time,
            actor: "Could not be decrypted",
            action: item.action,
            outcome: "Could not be decrypted",
            tone: item.tone,
          });
          continue;
        }
      }
      const isTempUnavailable =
        keyStatus.status === "vault_unavailable" ||
        keyStatus.status === "key_missing_unexpected";
      out.push({
        id: item.id,
        orgId: item.orgId,
        time: item.time,
        actor: isTempUnavailable ? "Temporarily unavailable" : "[Unavailable — key destroyed]",
        action: item.action,
        outcome: isTempUnavailable
          ? "Temporarily unavailable"
          : "Key destroyed (permanently unreadable)",
        tone: item.tone,
      });
    } else if (item && typeof item === "object") {
      out.push(item as ManagedAuditRuntimeEntry);
    }
  }
  return out;
}

const resolveImpersonationStorePathOrNullEffect = (input: {
  readonly orgId?: string | null;
  readonly segments: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string | null> => {
  const env = input.env ?? process.env;
  const orgId = input.orgId?.trim() || null;
  return resolveManagedStorePathEffect({
    orgId,
    segments: input.segments,
    env,
  }).pipe(Effect.orElseSucceed(() => null));
};

export function canImpersonate(role: string): boolean {
  const r = role.trim().toLowerCase();
  return (
    r === "owner" ||
    r === "admin" ||
    r === "org admin" ||
    r === "orgadmin" ||
    r.includes("owner") ||
    (r.includes("admin") && !r.includes("billing"))
  );
}

/** HH:MM:SS clock fragment used on managed audit feed entries. */
export function clockTime(): string {
  return new Date().toISOString().slice(11, 19);
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export const listSupportAuditRuntimeEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<readonly ManagedAuditRuntimeEntry[]> =>
  Effect.gen(function* () {
    const key = orgId.trim();
    if (!key) return [];
    const storePath = yield* resolveImpersonationStorePathOrNullEffect({
      orgId: key,
      segments: MANAGED_AUDIT_RUNTIME_SEGMENTS,
      env,
    });
    if (storePath && canUsePostgresStore(storePath, env)) {
      const raw = yield* Effect.tryPromise({
        try: () => readJsonObjectFile(storePath, env),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }).pipe(Effect.orElseSucceed(() => null));
      const keyStatus = yield* readOrgAuditKeyStatusEffect(key, env);
      return hydrateStoredRuntimeEntries(raw, keyStatus).filter((entry) => entry.orgId === key);
    }
    const map = yield* Ref.get(auditRuntimeByOrgRef);
    return map.get(key) ?? [];
  });

const pushAuditEffect = (
  entry: ManagedAuditRuntimeEntry,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void> =>
  Effect.gen(function* () {
    // Copy now. `process.env` can change while the audit key is read, and a path
    // resolved under one home must not be written after the home has moved.
    const storeEnv = { ...env };
    const orgKey = entry.orgId.trim();
    if (!orgKey) return;
    const storePath = yield* resolveImpersonationStorePathOrNullEffect({
      orgId: orgKey,
      segments: MANAGED_AUDIT_RUNTIME_SEGMENTS,
      env: storeEnv,
    });
    if (storePath && canUsePostgresStore(storePath, storeEnv)) {
      const auditKey = yield* getOrCreateOrgAuditKeyEffect(orgKey, storeEnv).pipe(
        Effect.catch(() => Effect.succeed(null as Buffer | null))
      );
      if (!auditKey) return;
      const encryptedRecord: StoredEncryptedRuntimeEntry = {
        id: entry.id,
        entryId: entry.id,
        orgId: orgKey,
        time: entry.time,
        action: entry.action,
        tone: entry.tone,
        cryptoVersion: AUDIT_CRYPTO_VERSION,
        encryptedDetails: encryptAuditDetails(
          {
            actor: entry.actor,
            outcome: entry.outcome,
            ...(entry.noteId ? { noteId: entry.noteId } : {}),
            ...(entry.target ? { target: entry.target } : {}),
            ...(entry.privateOwnerUserId ? { privateOwnerUserId: entry.privateOwnerUserId } : {}),
            ...(entry.privateItem ? { privateItem: true } : {}),
            ...(entry.details ? { details: entry.details } : {}),
          },
          auditKey,
          { entryId: entry.id, orgId: orgKey, action: entry.action }
        ),
      };
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(
            storePath,
            (current) => {
              const cur = Array.isArray(current?.entries) ? current.entries : [];
              return { entries: [encryptedRecord, ...cur].slice(0, 200) };
            },
            storeEnv
          ).then(() => undefined),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            console.error(
              `[managed-audit] runtime feed Postgres write failed: ${err.message || String(err)}`
            );
          })
        )
      );
      return;
    }
    const map = new Map(yield* Ref.get(auditRuntimeByOrgRef));
    const cur = map.get(orgKey) ?? [];
    map.set(orgKey, [entry, ...cur].slice(0, 200));
    yield* Ref.set(auditRuntimeByOrgRef, map);
  });

/** Org-partitioned runtime audit feed (impersonation, passkey enroll, …) — CC3 / P10. */
const appendManagedAuditRuntime = (
  entry: Omit<ManagedAuditRuntimeEntry, "id" | "time"> & {
    readonly id?: string;
    readonly time?: string;
  },
  env: NodeJS.ProcessEnv,
  requireDurable: boolean
): Effect.Effect<string, Error> => {
  const orgId = entry.orgId.trim();
  if (!orgId) return Effect.succeed("");
  const action = assertAuditActionName(entry.action);
  const id = entry.id ?? newId("aud");
  const time = entry.time ?? clockTime();
  const sealed: ManagedAuditRuntimeEntry = {
    id,
    orgId,
    time,
    actor: entry.actor,
    action,
    outcome: entry.outcome,
    tone: entry.tone,
    ...(entry.noteId ? { noteId: entry.noteId } : {}),
    ...(entry.target ? { target: entry.target } : {}),
    ...(entry.privateOwnerUserId ? { privateOwnerUserId: entry.privateOwnerUserId } : {}),
    ...(entry.privateItem ? { privateItem: true } : {}),
    ...(entry.details ? { details: entry.details } : {}),
  };
  return Effect.gen(function* () {
    yield* pushAuditEffect(sealed, env);
    // Durable hash chain for Home/Audit integrity status. Most callers keep
    // the in-memory feed when a disk write fails. Policy and key changes
    // require the durable record before they take effect.
    const { appendManagedAuditChainEntryEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/audit-chain")
    );
    const durable = appendManagedAuditChainEntryEffect({ entry: sealed, env });
    if (requireDurable) {
      yield* durable;
    } else {
      yield* durable.pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            console.error(
              `[managed-audit] durable chain append failed: ${err.message || String(err)}`
            );
          })
        )
      );
    }
    return id;
  });
};

/** Org-partitioned runtime audit feed (impersonation, passkey enroll, …) — CC3 / P10. */
export const appendManagedAuditRuntimeEffect = (
  entry: Omit<ManagedAuditRuntimeEntry, "id" | "time"> & {
    readonly id?: string;
    readonly time?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string> => appendManagedAuditRuntime(entry, env, false).pipe(Effect.orDie);

/** Same audit write, but a durable chain failure fails the caller. */
export const appendManagedAuditRuntimeStrictEffect = (
  entry: Omit<ManagedAuditRuntimeEntry, "id" | "time"> & {
    readonly id?: string;
    readonly time?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, Error> => appendManagedAuditRuntime(entry, env, true);

const AUDIT_JSONL_SEGMENTS = ["support-impersonation-audit.jsonl"] as const;

/**
 * Resolve the durable impersonation JSONL path for an org.
 * Multi-tenant: `$CLAWQL_HOME/orgs/<orgId>/support-impersonation-audit.jsonl`.
 * Single-tenant: `$CLAWQL_HOME/support-impersonation-audit.jsonl` (same helper as other stores).
 */
export const resolveImpersonationAuditJsonlPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: AUDIT_JSONL_SEGMENTS,
    env: input.env,
  }).pipe(
    Effect.mapError(
      (e) => new Error(e.detail ?? `Cannot resolve impersonation audit path for org (${e.reason})`)
    ),
    Effect.orDie
  );

/**
 * Append-only durable impersonation audit record.
 * When `CLAWQL_STATE_DATABASE_URL` is set, writes directly to the append-only,
 * hash-chained Postgres `clawql_audit_chain` table (tenant RLS + immutable triggers).
 * Without Postgres, appends a per-org AES-256-GCM encrypted JSONL line under the org home.
 */
const appendDurableAuditEffect = (input: {
  readonly orgId: string;
  readonly chainEntry: ManagedAuditRuntimeEntry;
  readonly body: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (stateDatabaseUrl(env)) {
      const { appendManagedAuditChainEntryEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/audit-chain")
      );
      yield* appendManagedAuditChainEntryEffect({
        entry: input.chainEntry,
        env,
      }).pipe(Effect.asVoid);
      return;
    }
    const jsonlPath = yield* resolveImpersonationAuditJsonlPathEffect({
      orgId: input.orgId,
      env,
    });
    const key = yield* getOrCreateOrgAuditKeyEffect(input.orgId, env).pipe(
      Effect.mapError((cause) => new Error(cause.reason, { cause }))
    );
    // Fail closed: write errors propagate so start/stop cannot succeed without
    // a durable encrypted record (do not swallow disk / permission failures).
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(path.dirname(jsonlPath), { recursive: true });
        const writtenAt = new Date().toISOString();
        const entryId = input.chainEntry.id;
        const encryptedDetails = encryptAuditDetails(input.body, key, {
          entryId,
          orgId: input.orgId,
          action: input.chainEntry.action,
        });
        const recordWithoutHash = {
          entryId,
          orgId: input.orgId,
          type: String(input.body.type ?? ""),
          action: input.chainEntry.action,
          writtenAt,
          cryptoVersion: AUDIT_CRYPTO_VERSION,
          encryptedDetails,
        };
        const contentHash = createHash("sha256")
          .update(JSON.stringify(recordWithoutHash))
          .digest("hex");
        const line = JSON.stringify({
          ...recordWithoutHash,
          contentHash,
        });
        await appendFile(jsonlPath, `${line}\n`, { encoding: "utf8", flag: "a" });
      },
      catch: (e) =>
        e instanceof Error
          ? e
          : new Error(`durable impersonation audit write failed: ${String(e)}`),
    });
  });

/** List durable support impersonation start/stop audit records for an org. */
export const listDurableImpersonationAuditEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly DurableImpersonationAuditRecord[]> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    if (!orgId) return [];
    if (stateDatabaseUrl(env)) {
      const { loadManagedAuditChainRecordsEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/audit-chain")
      );
      const records = yield* loadManagedAuditChainRecordsEffect({ orgId, env }).pipe(
        Effect.orElseSucceed(() => [])
      );
      return records
        .filter((row) => row.action.startsWith("support.impersonation."))
        .map((row) => ({
          ...row.details,
          ...row,
          type: row.action.replaceAll(".", "_").toUpperCase(),
        }));
    }
    const jsonlPath = yield* resolveImpersonationAuditJsonlPathEffect({ orgId, env });
    const rawRows = yield* Effect.tryPromise({
      try: async () => {
        const text = await readFile(jsonlPath, "utf8");
        return text
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as DurableImpersonationAuditRecord);
      },
      catch: () => [] as DurableImpersonationAuditRecord[],
    }).pipe(Effect.orElseSucceed(() => [] as DurableImpersonationAuditRecord[]));

    const hasEncrypted = rawRows.some(
      (r) =>
        r.cryptoVersion === AUDIT_CRYPTO_VERSION &&
        isEncryptedAuditDetailsEnvelope(r.encryptedDetails)
    );
    const key = hasEncrypted
      ? yield* readOrgAuditKeyEffect(orgId, env).pipe(
          Effect.catch(() => Effect.succeed(null as Buffer | null))
        )
      : null;

    return rawRows.map((row) => {
      if (
        row.cryptoVersion === AUDIT_CRYPTO_VERSION &&
        isEncryptedAuditDetailsEnvelope(row.encryptedDetails)
      ) {
        if (key) {
          try {
            const dec = decryptAuditDetails<Record<string, unknown>>(row.encryptedDetails, key, {
              entryId: String(row.entryId ?? ""),
              orgId: String(row.orgId ?? orgId),
              action: typeof row.action === "string" ? row.action : undefined,
            });
            return { ...dec, ...row };
          } catch {
            // Fall through to redacted record.
          }
        }
        return { ...row, cryptoShredded: true };
      }
      return row;
    });
  });

export const getActiveImpersonationEffect = (
  actorUserId: string,
  options?: { readonly orgId?: string | null; readonly env?: NodeJS.ProcessEnv }
): Effect.Effect<SupportImpersonation | null> =>
  Effect.gen(function* () {
    const env = options?.env ?? process.env;
    const storePath = yield* resolveImpersonationStorePathOrNullEffect({
      orgId: options?.orgId,
      segments: IMPERSONATION_STATE_SEGMENTS,
      env,
    });
    if (storePath && canUsePostgresStore(storePath, env)) {
      const raw = yield* Effect.tryPromise({
        try: () => readJsonObjectFile(storePath, env),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }).pipe(Effect.orElseSucceed(() => null));
      const state = asImpersonationStateFile(raw);
      return state.activeByActor[actorUserId] ?? null;
    }
    const map = yield* Ref.get(activeByActorRef);
    return map.get(actorUserId) ?? null;
  });

export const startImpersonationEffect = (input: {
  readonly actor: ManagedSession;
  readonly targetUserId: string;
  readonly targetEmail: string;
  readonly targetDisplayName: string;
  readonly reason: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  SupportImpersonation,
  {
    readonly _tag: "Forbidden" | "BadRequest" | "AuditWriteFailed";
    readonly message: string;
  }
> =>
  Effect.gen(function* () {
    if (!canImpersonate(input.actor.role)) {
      return yield* Effect.fail({
        _tag: "Forbidden" as const,
        message: "Only Owner or Admin may start support impersonation",
      });
    }
    const reason = input.reason.trim();
    if (reason.length < 8) {
      return yield* Effect.fail({
        _tag: "BadRequest" as const,
        message: "Reason required (min 8 characters) — this is written to the audit trail",
      });
    }
    if (input.targetUserId === input.actor.userId) {
      return yield* Effect.fail({
        _tag: "BadRequest" as const,
        message: "Cannot impersonate yourself",
      });
    }

    const orgId = input.actor.orgId.trim();
    if (!orgId) {
      return yield* Effect.fail({
        _tag: "BadRequest" as const,
        message: "Session org is required to start support impersonation",
      });
    }

    // Dynamic import keeps clawql-payments out of the impersonation module graph
    // until start runs (dashboard vitest loads this file without payments dist).
    const { listManagedTeamEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/team")
    );
    const team = yield* listManagedTeamEffect({
      orgId,
      env: input.env,
    }).pipe(Effect.orDie);

    const targetId = input.targetUserId.trim();
    const targetEmailRaw = input.targetEmail.trim().toLowerCase();
    const member = team.people.find(
      (p) =>
        (targetId && p.id === targetId) ||
        (targetEmailRaw && p.email.trim().toLowerCase() === targetEmailRaw)
    );
    if (!member) {
      return yield* Effect.fail({
        _tag: "BadRequest" as const,
        message: "Target is not a member of this organization",
      });
    }
    // If both id and email were supplied, they must name the same person.
    if (
      targetId &&
      targetEmailRaw &&
      (member.id !== targetId || member.email.trim().toLowerCase() !== targetEmailRaw)
    ) {
      return yield* Effect.fail({
        _tag: "BadRequest" as const,
        message: "Target user id and email do not match the same org member",
      });
    }

    const record: SupportImpersonation = {
      id: newId("imp"),
      orgId,
      actorUserId: input.actor.userId,
      actorEmail: input.actor.email,
      actorRole: input.actor.role,
      targetUserId: member.id,
      targetEmail: member.email,
      targetDisplayName: member.name || input.targetDisplayName || member.email,
      reason,
      startedAt: new Date().toISOString(),
    };

    const startAuditEntry: ManagedAuditRuntimeEntry = {
      id: record.id,
      orgId: record.orgId,
      time: clockTime(),
      actor: input.actor.email,
      action: "support.impersonation.start",
      outcome: `target=${record.targetEmail}; reason=${reason}`,
      tone: "warn",
      target: record.targetEmail,
      details: {
        impersonationId: record.id,
        targetUserId: record.targetUserId,
        targetEmail: record.targetEmail,
        reason,
      },
    };

    // Durable audit before activating — refuse start if the write fails.
    yield* appendDurableAuditEffect({
      orgId: record.orgId,
      env: input.env,
      chainEntry: startAuditEntry,
      body: {
        type: "SUPPORT_IMPERSONATION_START",
        impersonationId: record.id,
        orgId: record.orgId,
        actorUserId: record.actorUserId,
        actorEmail: record.actorEmail,
        targetUserId: record.targetUserId,
        targetEmail: record.targetEmail,
        reason: record.reason,
      },
    }).pipe(
      Effect.mapError((e) => ({
        _tag: "AuditWriteFailed" as const,
        message: e.message || "Durable impersonation audit write failed",
      }))
    );

    const env = input.env ?? process.env;
    const stateStorePath = yield* resolveImpersonationStorePathOrNullEffect({
      orgId: record.orgId,
      segments: IMPERSONATION_STATE_SEGMENTS,
      env,
    });
    if (stateStorePath && canUsePostgresStore(stateStorePath, env)) {
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(
            stateStorePath,
            (current) => {
              const file = asImpersonationStateFile(current);
              return {
                activeByActor: {
                  ...file.activeByActor,
                  [input.actor.userId]: record,
                },
                history: [record, ...file.history].slice(0, 500),
              };
            },
            env
          ).then(() => undefined),
        catch: (e) => ({
          _tag: "AuditWriteFailed" as const,
          message:
            e instanceof Error ? e.message : "Failed to persist active impersonation session",
        }),
      });
    } else {
      const map = new Map(yield* Ref.get(activeByActorRef));
      map.set(input.actor.userId, record);
      yield* Ref.set(activeByActorRef, map);

      const hist = yield* Ref.get(historyRef);
      yield* Ref.set(historyRef, [record, ...hist].slice(0, 500));
    }

    yield* pushAuditEffect(startAuditEntry, env);

    return record;
  });

export type StopImpersonationResult = {
  readonly ended: SupportImpersonation;
  /** False when durable JSONL append failed after the session was cleared. */
  readonly auditWritten: boolean;
  readonly auditError?: string;
};

/**
 * End impersonation. Always clears the active session (access decreases) even
 * when the durable audit write fails — fail closed only when access increases.
 */
export const stopImpersonationEffect = (input: {
  readonly actorUserId: string;
  readonly actorEmail: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StopImpersonationResult | null> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stateStorePath = yield* resolveImpersonationStorePathOrNullEffect({
      orgId: input.orgId,
      segments: IMPERSONATION_STATE_SEGMENTS,
      env,
    });

    let active: SupportImpersonation | null = null;
    if (stateStorePath && canUsePostgresStore(stateStorePath, env)) {
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(
            stateStorePath,
            (current) => {
              // Postgres retries on CAS conflict — reset captured state each attempt.
              active = null;
              const file = asImpersonationStateFile(current);
              const existing = file.activeByActor[input.actorUserId];
              if (!existing) {
                return { activeByActor: file.activeByActor, history: file.history };
              }
              active = existing;
              const nextActive = { ...file.activeByActor };
              delete nextActive[input.actorUserId];
              return { activeByActor: nextActive, history: file.history };
            },
            env
          ).then(() => undefined),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }).pipe(Effect.orDie);
      if (!active) return null;
    } else {
      const map = new Map(yield* Ref.get(activeByActorRef));
      const existing = map.get(input.actorUserId);
      if (!existing) return null;
      active = existing;
      // Clear first — stopping must not depend on the audit disk.
      map.delete(input.actorUserId);
      yield* Ref.set(activeByActorRef, map);
    }

    const ended: SupportImpersonation = {
      ...active,
      endedAt: new Date().toISOString(),
    };

    const stopAuditEntry: ManagedAuditRuntimeEntry = {
      id: newId("imp_end"),
      orgId: active.orgId,
      time: clockTime(),
      actor: input.actorEmail,
      action: "support.impersonation.stop",
      outcome: `target=${active.targetEmail}; ended after start ${active.startedAt}`,
      tone: "ok",
      target: active.targetEmail,
      details: {
        impersonationId: active.id,
        targetUserId: active.targetUserId,
        targetEmail: active.targetEmail,
        startedAt: active.startedAt,
        endedAt: ended.endedAt,
      },
    };

    yield* pushAuditEffect(stopAuditEntry, env);

    const auditAttempt = yield* appendDurableAuditEffect({
      orgId: active.orgId,
      env,
      chainEntry: stopAuditEntry,
      body: {
        type: "SUPPORT_IMPERSONATION_STOP",
        impersonationId: active.id,
        orgId: active.orgId,
        actorUserId: active.actorUserId,
        targetUserId: active.targetUserId,
        targetEmail: active.targetEmail,
        startedAt: active.startedAt,
        endedAt: ended.endedAt,
      },
    }).pipe(
      Effect.as({ auditWritten: true as const }),
      Effect.catch((e) =>
        Effect.sync(() => {
          const auditError = e.message || "Durable impersonation audit write failed";
          console.error(
            `[impersonation] durable STOP audit failed after session cleared: ${auditError}`
          );
          return { auditWritten: false as const, auditError };
        })
      )
    );

    return {
      ended,
      auditWritten: auditAttempt.auditWritten,
      ...(auditAttempt.auditWritten ? {} : { auditError: auditAttempt.auditError }),
    };
  });

/** Test helper — clear runtime state. */
export const resetImpersonationForTestsEffect = (): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* Ref.set(activeByActorRef, new Map());
    yield* Ref.set(historyRef, []);
    yield* Ref.set(auditRuntimeByOrgRef, new Map());
  });
