/**
 * Customer computer pairing store (T07).
 *
 * Records live at `Dashboard/runners.json` through `resolveManagedStorePathEffect`.
 * Codes and tokens are stored only as SHA-256 hex hashes.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { setConnectedRunnersMetric } from "clawql-api";
import {
  listPostgresJsonStatePaths,
  readJsonObjectFile,
  resolveStateHome,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  updateJsonObject,
} from "clawql-core";
import { getOrg } from "clawql-payments";
import { Data, Effect } from "effect";

import { resolveConsoleOrigin } from "@/lib/managed/console-origin";
import { resolveManagedStorePathEffect, sanitizeManagedOrgIdEffect } from "@/lib/managed/org-home";
import {
  type IdentityAliasLookupError,
  resolveOrgMemberAliasesEffect,
} from "@/lib/managed/org-actor";
import type { PairingCode, RunnerRecord } from "@/lib/managed/live/runner-types";

export type { PairingCode, RunnerRecord };

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const RUNNER_ONLINE_WINDOW_MS = 45_000;
export const RUNNER_LABEL_MAX = 60;
export const PAIRING_FAILED_BODY = { error: "Pairing failed" } as const;

export class RunnerStoreError extends Data.TaggedError("RunnerStoreError")<{
  readonly reason:
    | "pairing_failed"
    | "unavailable"
    | "not_found"
    | "forbidden"
    | "invalid_label"
    | "invalid_platform"
    | "org_invalid";
  readonly message: string;
}> {}

type RunnersFile = {
  readonly runners: RunnerRecord[];
  readonly pairingCodes: PairingCode[];
};

export type PublicRunner = {
  readonly id: string;
  readonly ownerUserId: string;
  readonly label: string;
  readonly platform: "darwin" | "linux";
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
  readonly online: boolean;
  readonly revokedAt: string | null;
  readonly capabilities: RunnerRecord["capabilities"];
  readonly mine: boolean;
};

const STORE_SEGMENTS = ["Dashboard", "runners.json"] as const;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashesEqual(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  if (left.length !== 32 || right.length !== 32 || left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

function orgPart(orgId: string): string {
  return Buffer.from(orgId, "utf8").toString("base64url");
}

function decodeOrgPart(part: string): string {
  return Buffer.from(part, "base64url").toString("utf8");
}

function emptyFile(): RunnersFile {
  return { runners: [], pairingCodes: [] };
}

function asRunnersFile(raw: Record<string, unknown> | null): RunnersFile {
  if (!raw) return emptyFile();
  const runners = Array.isArray(raw.runners) ? (raw.runners as RunnerRecord[]) : [];
  const pairingCodes = Array.isArray(raw.pairingCodes) ? (raw.pairingCodes as PairingCode[]) : [];
  return { runners, pairingCodes };
}

function toStored(file: RunnersFile): Record<string, unknown> {
  return { runners: file.runners, pairingCodes: file.pairingCodes };
}

function normalizeLabel(label: string): string {
  return label.trim().slice(0, RUNNER_LABEL_MAX);
}

export function isRunnerOnline(record: RunnerRecord, now: Date | string | number): boolean {
  if (record.revokedAt) return false;
  if (!record.lastSeenAt) return false;
  const seen = Date.parse(record.lastSeenAt);
  const at =
    now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(String(now));
  if (!Number.isFinite(seen) || !Number.isFinite(at)) return false;
  return at - seen <= RUNNER_ONLINE_WINDOW_MS && at - seen >= 0;
}

export function publicRunnerView(
  record: RunnerRecord,
  input: { readonly actorUserId: string; readonly now?: Date }
): PublicRunner {
  return {
    id: record.id,
    ownerUserId: record.ownerUserId,
    label: record.label,
    platform: record.platform,
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    online: isRunnerOnline(record, input.now ?? new Date()),
    revokedAt: record.revokedAt,
    capabilities: record.capabilities,
    mine: record.ownerUserId === input.actorUserId,
  };
}

const storePathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, RunnerStoreError> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: STORE_SEGMENTS,
    env: input.env,
  }).pipe(
    Effect.mapError(
      (err) =>
        new RunnerStoreError({
          reason: "org_invalid",
          message: err.detail ?? err.reason,
        })
    )
  );

const readStoreEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<RunnersFile, RunnerStoreError> =>
  Effect.gen(function* () {
    const path = yield* storePathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) =>
        new RunnerStoreError({
          reason: "org_invalid",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    return asRunnersFile(raw);
  });

const updateStoreEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly change: (current: RunnersFile) => RunnersFile;
}): Effect.Effect<RunnersFile, RunnerStoreError> =>
  Effect.gen(function* () {
    const path = yield* storePathEffect(input);
    const next = yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => toStored(input.change(asRunnersFile(current))),
          input.env
        ),
      catch: (cause) =>
        new RunnerStoreError({
          reason: "org_invalid",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    return asRunnersFile(next);
  });

function pairingFailed(): RunnerStoreError {
  return new RunnerStoreError({
    reason: "pairing_failed",
    message: PAIRING_FAILED_BODY.error,
  });
}

function findPairingCode(file: RunnersFile, presentedHash: string): PairingCode | null {
  let matched: PairingCode | null = null;
  for (const row of file.pairingCodes) {
    const equal = hashesEqual(row.codeHash, presentedHash);
    if (equal && matched === null) matched = row;
  }
  return matched;
}

function findRunnerByToken(
  file: RunnersFile,
  runnerId: string,
  presentedHash: string
): RunnerRecord | null {
  let match: RunnerRecord | null = null;
  for (const row of file.runners) {
    const sameId = row.id === runnerId;
    const hashOk = hashesEqual(row.tokenHash, presentedHash);
    if (sameId && hashOk && match === null) match = row;
  }
  return match;
}

function storeUnavailable(): RunnerStoreError {
  return new RunnerStoreError({
    reason: "unavailable",
    message: "Authentication is temporarily unavailable",
  });
}

function identityUnavailable(err: IdentityAliasLookupError): RunnerStoreError {
  console.error(`[managed-runners] Identity store lookup failed: ${err.message.slice(0, 160)}`);
  return storeUnavailable();
}

const ownerIsActiveMemberEffect = (input: {
  readonly orgId: string;
  readonly ownerUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, RunnerStoreError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const org = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: () => storeUnavailable(),
    });
    const { aliases } = yield* resolveOrgMemberAliasesEffect(input.ownerUserId, env).pipe(
      Effect.mapError(identityUnavailable)
    );
    return Boolean(
      org?.members.some(
        (member) => aliases.includes(member.memberTenantId) && member.status === "active"
      )
    );
  });

export function pairingCommand(input: {
  readonly code: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const origin = resolveConsoleOrigin(input.env ?? process.env);
  return `ontologiql runner pair --code ${input.code} --url ${origin}`;
}

export const issuePairingCodeEffect = (input: {
  readonly orgId: string;
  readonly ownerUserId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<
  { readonly code: string; readonly expiresAt: string; readonly command: string },
  RunnerStoreError
> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(() => pairingFailed())
    );
    const ownerUserId = input.ownerUserId.trim();
    if (!ownerUserId) return yield* Effect.fail(pairingFailed());
    const secret = randomBytes(32).toString("base64url");
    const code = `clpair_${orgPart(orgId)}.${secret}`;
    const now = input.now ?? new Date();
    const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS).toISOString();
    const record: PairingCode = {
      codeHash: sha256Hex(code),
      ownerUserId,
      expiresAt,
      usedAt: null,
    };
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => ({
        runners: current.runners,
        pairingCodes: [
          ...current.pairingCodes.filter(
            (row) => !row.usedAt && Date.parse(row.expiresAt) > now.getTime()
          ),
          record,
        ],
      }),
    });
    return {
      code,
      expiresAt,
      command: pairingCommand({ code, env: input.env }),
    };
  });

function parsePairingCode(code: string): { orgIdRaw: string; presented: string } | null {
  const presented = code.trim();
  if (!presented.startsWith("clpair_")) return null;
  const rest = presented.slice("clpair_".length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) return null;
  const orgEncoded = rest.slice(0, dot);
  try {
    return { orgIdRaw: decodeOrgPart(orgEncoded), presented };
  } catch {
    return null;
  }
}

function parseRunnerToken(
  token: string
): { orgIdRaw: string; runnerId: string; presented: string } | null {
  const presented = token.trim();
  if (!presented.startsWith("clrnr_")) return null;
  const rest = presented.slice("clrnr_".length);
  const first = rest.indexOf(".");
  if (first <= 0) return null;
  const second = rest.indexOf(".", first + 1);
  if (second <= first + 1 || second === rest.length - 1) return null;
  const orgEncoded = rest.slice(0, first);
  const runnerId = rest.slice(first + 1, second);
  if (!/^rnr_[0-9a-f]{16}$/.test(runnerId)) return null;
  try {
    return { orgIdRaw: decodeOrgPart(orgEncoded), runnerId, presented };
  } catch {
    return null;
  }
}

export const consumePairingCodeEffect = (input: {
  readonly code: string;
  readonly label: string;
  readonly platform: string;
  readonly runnerVersion: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<
  { readonly runnerId: string; readonly token: string; readonly orgId: string },
  RunnerStoreError
> =>
  Effect.gen(function* () {
    const parsed = parsePairingCode(input.code);
    if (!parsed) return yield* Effect.fail(pairingFailed());
    const orgId = yield* sanitizeManagedOrgIdEffect(parsed.orgIdRaw).pipe(
      Effect.mapError(() => pairingFailed())
    );
    const platform = input.platform.trim();
    if (platform !== "darwin" && platform !== "linux") {
      return yield* Effect.fail(pairingFailed());
    }
    const label = normalizeLabel(input.label) || "Computer";
    const now = input.now ?? new Date();
    const presentedHash = sha256Hex(parsed.presented);
    const preview = yield* readStoreEffect({ orgId, env: input.env });
    const previewMatch = findPairingCode(preview, presentedHash);
    if (
      !previewMatch ||
      previewMatch.usedAt ||
      Date.parse(previewMatch.expiresAt) <= now.getTime()
    ) {
      return yield* Effect.fail(pairingFailed());
    }
    const ownerActive = yield* ownerIsActiveMemberEffect({
      orgId,
      ownerUserId: previewMatch.ownerUserId,
      env: input.env,
    });
    if (!ownerActive) return yield* Effect.fail(pairingFailed());

    const runnerId = `rnr_${randomBytes(8).toString("hex")}`;
    const token = `clrnr_${orgPart(orgId)}.${runnerId}.${randomBytes(32).toString("base64url")}`;
    const tokenHash = sha256Hex(token);

    let consumed = false;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        // Postgres retries this function. A losing attempt must not keep an
        // earlier success flag, or the caller returns a token that was never stored.
        consumed = false;
        const matched = findPairingCode(current, presentedHash);
        if (!matched || matched.usedAt || Date.parse(matched.expiresAt) <= now.getTime()) {
          return current;
        }
        consumed = true;
        const usedAt = nowIso(now);
        const runner: RunnerRecord = {
          id: runnerId,
          ownerUserId: matched.ownerUserId,
          label,
          platform,
          tokenHash,
          createdAt: usedAt,
          lastSeenAt: usedAt,
          revokedAt: null,
          capabilities: {
            agents: [],
            projects: [],
            sandbox: "none",
            localModel: null,
            runnerVersion: input.runnerVersion.trim() || "unknown",
            protocolVersion: 1,
          },
        };
        return {
          runners: [...current.runners, runner],
          pairingCodes: current.pairingCodes.map((row) =>
            hashesEqual(row.codeHash, presentedHash) ? { ...row, usedAt } : row
          ),
        };
      },
    });
    if (!consumed) return yield* Effect.fail(pairingFailed());
    const stored = yield* readStoreEffect({ orgId, env: input.env });
    const saved = stored.runners.find(
      (row) => row.id === runnerId && hashesEqual(row.tokenHash, tokenHash) && !row.revokedAt
    );
    if (!saved) return yield* Effect.fail(pairingFailed());
    const stillMember = yield* ownerIsActiveMemberEffect({
      orgId,
      ownerUserId: saved.ownerUserId,
      env: input.env,
    }).pipe(
      // The caller never receives this token, so undo the pairing. Otherwise the
      // 503 asks for a retry that the already used code would always refuse.
      Effect.tapError(() =>
        updateStoreEffect({
          orgId,
          env: input.env,
          change: (current) => ({
            runners: current.runners.filter((row) => row.id !== runnerId),
            pairingCodes: current.pairingCodes.map((row) =>
              hashesEqual(row.codeHash, presentedHash) ? { ...row, usedAt: null } : row
            ),
          }),
        }).pipe(Effect.ignore)
      )
    );
    if (!stillMember) return yield* Effect.fail(pairingFailed());
    return { runnerId, token, orgId };
  });

const RUNNER_TOUCH_COALESCE_MS = 40;
type PendingTouchBatch = {
  readonly updates: Map<string, { readonly tokenHash: string; readonly seen: string }>;
  readonly promise: Promise<Map<string, RunnerRecord>>;
};
const pendingRunnerTouchBatches = new Map<string, PendingTouchBatch>();

function coalesceRunnerTouch(input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly tokenHash: string;
  readonly seen: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<RunnerRecord | null> {
  const key = `${resolveStateHome(input.env)}:${input.orgId}`;
  let batch = pendingRunnerTouchBatches.get(key);
  if (!batch) {
    const updates = new Map<string, { readonly tokenHash: string; readonly seen: string }>();
    const promise = new Promise<Map<string, RunnerRecord>>((resolve, reject) => {
      setTimeout(() => {
        pendingRunnerTouchBatches.delete(key);
        const foundMap = new Map<string, RunnerRecord>();
        void Effect.runPromise(
          updateStoreEffect({
            orgId: input.orgId,
            env: input.env,
            change: (current) => {
              foundMap.clear();
              const nextRunners = current.runners.map((row) => {
                const req = updates.get(row.id);
                if (!req || row.revokedAt || !hashesEqual(row.tokenHash, req.tokenHash)) {
                  return row;
                }
                const updated = { ...row, lastSeenAt: req.seen };
                foundMap.set(row.id, updated);
                return updated;
              });
              return { pairingCodes: current.pairingCodes, runners: nextRunners };
            },
          })
        ).then(
          () => resolve(foundMap),
          (err) => reject(err)
        );
      }, RUNNER_TOUCH_COALESCE_MS);
    });
    batch = { updates, promise };
    pendingRunnerTouchBatches.set(key, batch);
  }
  batch.updates.set(input.runnerId, { tokenHash: input.tokenHash, seen: input.seen });
  return batch.promise.then((foundMap) => foundMap.get(input.runnerId) ?? null);
}

export const authenticateRunnerTokenEffect = (input: {
  readonly token: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly touch?: boolean;
}): Effect.Effect<{ readonly orgId: string; readonly runner: RunnerRecord }, RunnerStoreError> =>
  Effect.gen(function* () {
    const parsed = parseRunnerToken(input.token);
    if (!parsed) return yield* Effect.fail(pairingFailed());
    const orgId = yield* sanitizeManagedOrgIdEffect(parsed.orgIdRaw).pipe(
      Effect.mapError(() => pairingFailed())
    );
    const presentedHash = sha256Hex(parsed.presented);
    const now = input.now ?? new Date();
    const preview = yield* readStoreEffect({ orgId, env: input.env });
    const previewMatch = findRunnerByToken(preview, parsed.runnerId, presentedHash);
    if (!previewMatch || previewMatch.revokedAt) return yield* Effect.fail(pairingFailed());
    const ownerActive = yield* ownerIsActiveMemberEffect({
      orgId,
      ownerUserId: previewMatch.ownerUserId,
      env: input.env,
    });
    if (!ownerActive) return yield* Effect.fail(pairingFailed());

    const touch = input.touch !== false;
    if (!touch) {
      return { orgId, runner: previewMatch };
    }
    const seen = nowIso(now);
    if (!input.now) {
      // A store that cannot be written is an outage (503), not a crash (500).
      const updated = yield* Effect.tryPromise({
        try: () =>
          coalesceRunnerTouch({
            orgId,
            runnerId: parsed.runnerId,
            tokenHash: presentedHash,
            seen,
            env: input.env,
          }),
        catch: (cause) => {
          console.error(
            `[managed-runners] runner touch failed: ${cause instanceof Error ? cause.message.slice(0, 160) : String(cause).slice(0, 160)}`
          );
          return storeUnavailable();
        },
      });
      if (!updated) return yield* Effect.fail(pairingFailed());
      return { orgId, runner: updated };
    }
    let found: RunnerRecord | null = null;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        found = null;
        const match = findRunnerByToken(current, parsed.runnerId, presentedHash);
        if (!match || match.revokedAt) return current;
        found = { ...match, lastSeenAt: seen };
        return {
          pairingCodes: current.pairingCodes,
          runners: current.runners.map((row) =>
            row.id === match.id ? { ...row, lastSeenAt: seen } : row
          ),
        };
      },
    });
    if (!found) return yield* Effect.fail(pairingFailed());
    const stored = yield* readStoreEffect({ orgId, env: input.env });
    const saved = stored.runners.find(
      (row) =>
        row.id === parsed.runnerId && hashesEqual(row.tokenHash, presentedHash) && !row.revokedAt
    );
    if (!saved) return yield* Effect.fail(pairingFailed());
    const stillMember = yield* ownerIsActiveMemberEffect({
      orgId,
      ownerUserId: saved.ownerUserId,
      env: input.env,
    });
    if (!stillMember) return yield* Effect.fail(pairingFailed());
    return { orgId, runner: saved };
  });

export const getRunnerRecordEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<RunnerRecord | null, RunnerStoreError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(
        (err) =>
          new RunnerStoreError({
            reason: "org_invalid",
            message: err.detail ?? err.reason,
          })
      )
    );
    const file = yield* readStoreEffect({ orgId, env: input.env });
    return file.runners.find((row) => row.id === input.runnerId.trim()) ?? null;
  });

export const listRunnersEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly RunnerRecord[], RunnerStoreError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(
        (err) =>
          new RunnerStoreError({
            reason: "org_invalid",
            message: err.detail ?? err.reason,
          })
      )
    );
    const file = yield* readStoreEffect({ orgId, env: input.env });
    return file.runners.filter((row) => !row.revokedAt);
  });

export const revokeRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly actorUserId: string;
  readonly actorIsAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<RunnerRecord, RunnerStoreError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(() => new RunnerStoreError({ reason: "org_invalid", message: "org invalid" }))
    );
    const runnerId = input.runnerId.trim();
    let revoked: RunnerRecord | null = null;
    let forbidden = false;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        revoked = null;
        forbidden = false;
        const row = current.runners.find((item) => item.id === runnerId && !item.revokedAt);
        if (!row) return current;
        if (row.ownerUserId !== input.actorUserId && !input.actorIsAdmin) {
          forbidden = true;
          return current;
        }
        revoked = { ...row, revokedAt: nowIso(input.now) };
        return {
          pairingCodes: current.pairingCodes,
          runners: current.runners.map((item) => (item.id === runnerId ? revoked! : item)),
        };
      },
    });
    if (forbidden) {
      return yield* Effect.fail(
        new RunnerStoreError({
          reason: "forbidden",
          message: "Only the owner or an admin can disconnect this computer",
        })
      );
    }
    if (!revoked) {
      return yield* Effect.fail(
        new RunnerStoreError({ reason: "not_found", message: "Computer not found" })
      );
    }
    return revoked;
  });

export const renameRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly actorUserId: string;
  readonly label: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<RunnerRecord, RunnerStoreError> =>
  Effect.gen(function* () {
    const label = normalizeLabel(input.label);
    if (!label) {
      return yield* Effect.fail(
        new RunnerStoreError({ reason: "invalid_label", message: "Name is required" })
      );
    }
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(() => new RunnerStoreError({ reason: "org_invalid", message: "org invalid" }))
    );
    let renamed: RunnerRecord | null = null;
    let forbidden = false;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        renamed = null;
        forbidden = false;
        const row = current.runners.find(
          (item) => item.id === input.runnerId.trim() && !item.revokedAt
        );
        if (!row) return current;
        if (row.ownerUserId !== input.actorUserId) {
          forbidden = true;
          return current;
        }
        renamed = { ...row, label };
        return {
          pairingCodes: current.pairingCodes,
          runners: current.runners.map((item) => (item.id === row.id ? renamed! : item)),
        };
      },
    });
    if (forbidden) {
      return yield* Effect.fail(
        new RunnerStoreError({
          reason: "forbidden",
          message: "Only the owner can rename this computer",
        })
      );
    }
    if (!renamed) {
      return yield* Effect.fail(
        new RunnerStoreError({ reason: "not_found", message: "Computer not found" })
      );
    }
    return renamed;
  });

export const updateRunnerCapabilitiesEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly capabilities: NonNullable<RunnerRecord["capabilities"]>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<RunnerRecord, RunnerStoreError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(() => new RunnerStoreError({ reason: "org_invalid", message: "org invalid" }))
    );
    let updated: RunnerRecord | null = null;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        updated = null;
        const row = current.runners.find((item) => item.id === input.runnerId && !item.revokedAt);
        if (!row) return current;
        updated = {
          ...row,
          lastSeenAt: nowIso(input.now),
          capabilities: input.capabilities,
        };
        return {
          pairingCodes: current.pairingCodes,
          runners: current.runners.map((item) => (item.id === row.id ? updated! : item)),
        };
      },
    });
    if (!updated) {
      return yield* Effect.fail(
        new RunnerStoreError({ reason: "not_found", message: "Computer not found" })
      );
    }
    return updated;
  });

export const revokeRunnersForUserEffect = (input: {
  readonly orgId: string;
  /** Every id the member is stored under, from `resolveOrgMemberAliasesEffect`. */
  readonly ownerUserIds: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, RunnerStoreError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(() => new RunnerStoreError({ reason: "org_invalid", message: "org invalid" }))
    );
    const aliasSet = new Set(input.ownerUserIds);
    let count = 0;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        count = 0;
        const revokedAt = nowIso(input.now);
        const runners = current.runners.map((row) => {
          if (!aliasSet.has(row.ownerUserId) || row.revokedAt) return row;
          count += 1;
          return { ...row, revokedAt };
        });
        return {
          runners,
          pairingCodes: current.pairingCodes.filter((row) => !aliasSet.has(row.ownerUserId)),
        };
      },
    });
    return count;
  });

export const revokeAllRunnersForOrgEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, RunnerStoreError> =>
  Effect.gen(function* () {
    const orgId = yield* sanitizeManagedOrgIdEffect(input.orgId).pipe(
      Effect.mapError(() => new RunnerStoreError({ reason: "org_invalid", message: "org invalid" }))
    );
    let count = 0;
    yield* updateStoreEffect({
      orgId,
      env: input.env,
      change: (current) => {
        count = 0;
        const revokedAt = nowIso(input.now);
        const runners = current.runners.map((row) => {
          if (row.revokedAt) return row;
          count += 1;
          return { ...row, revokedAt };
        });
        return { runners, pairingCodes: [] };
      },
    });
    return count;
  });

export const assertActorMayRunCodingAgentOnRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly actorUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<RunnerRecord, RunnerStoreError> =>
  Effect.gen(function* () {
    const runners = yield* listRunnersEffect({ orgId: input.orgId, env: input.env });
    const runner = runners.find((row) => row.id === input.runnerId.trim());
    if (!runner) {
      return yield* Effect.fail(
        new RunnerStoreError({ reason: "not_found", message: "Computer not found" })
      );
    }
    const { aliases } = yield* resolveOrgMemberAliasesEffect(input.actorUserId, input.env).pipe(
      Effect.mapError(identityUnavailable)
    );
    if (!aliases.includes(runner.ownerUserId)) {
      return yield* Effect.fail(
        new RunnerStoreError({
          reason: "forbidden",
          message: "Only the owner can run coding agents on this computer",
        })
      );
    }
    return runner;
  });

/**
 * T31 Step 1 — Count online non-revoked runners across all orgs and update
 * the `clawql_runners_connected` Prometheus gauge.
 */
export function refreshConnectedRunnersMetricEffect(
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): Effect.Effect<number> {
  return Effect.tryPromise({
    try: async () => {
      const orgIds = new Set<string>();
      if (stateDatabaseUrl(env) && stateSystemDatabaseUrl(env)) {
        const paths = await listPostgresJsonStatePaths(env).catch(() => [] as string[]);
        for (const p of paths) {
          const match = /^orgs\/([^/]+)\/Dashboard\/runners\.json$/.exec(p);
          if (match?.[1]) orgIds.add(match[1]);
        }
      } else {
        const home = resolveStateHome(env);
        const entries = await readdir(join(home, "orgs"), { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
          if (ent.isDirectory()) orgIds.add(ent.name);
        }
      }

      let connected = 0;
      for (const orgId of orgIds) {
        const rows = await Effect.runPromise(listRunnersEffect({ orgId, env })).catch(
          () => [] as readonly RunnerRecord[]
        );
        for (const row of rows) {
          if (!row.revokedAt && isRunnerOnline(row, now)) {
            connected += 1;
          }
        }
      }
      setConnectedRunnersMetric(connected);
      return connected;
    },
    catch: () => 0,
  }).pipe(Effect.orElseSucceed(() => 0));
}
