/**
 * Durable org-deletion side-effect steps executed strictly inside
 * `AccountDeletionService` AFTER every authorization/sole-admin precheck passes
 * and the `AccountDeletionJob` is persisted:
 *
 *   1. Connected-computer local-copy wipe scheduling (`Dashboard/runner-pending-org-wipe/<runnerId>.json`
 *      + immediate online command enqueue) & runner revocation (T35 step 4).
 *   2. Safe best-effort upstream OAuth token revocation (`authMethod === "oauth_code"` only;
 *      GitHub `/token`, never `/grant`; Google multi-org account check) (T35 Decision 11).
 *   3. Hourly 12-month (365-day) TTL sweep for expired pending org wipe records.
 */

import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type ConsoleToRunnerEnvelope,
} from "clawql-agents";
import { decryptConnectionSecret } from "clawql-auth";
import {
  deleteJsonObjectFile,
  listPostgresJsonObjectsByPrefix,
  listPostgresJsonStatePaths,
  readJsonObjectFile,
  resolveContainedOrgHomeEffect,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateSystemDatabaseUrl,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";

export const RUNNER_ONLINE_WINDOW_MS = 45_000;
/** Pending offline computer wipe records expire automatically after 12 months (365 days). */
export const PENDING_ORG_WIPE_TTL_MS = 365 * 24 * 60 * 60_000;
export const RUNNER_PENDING_WIPE_PREFIX = "Dashboard/runner-pending-org-wipe/";

export type PendingOrgWipeRecord = {
  readonly version: 1;
  readonly runnerId: string;
  readonly orgId: string;
  readonly tokenHash: string;
  readonly seq: number;
  readonly commandId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly envelope: ConsoleToRunnerEnvelope;
};

export type ScheduledComputerWipe = {
  readonly runnerId: string;
  /** Present while the deletion job is in flight and in the completion response; omitted from saved completed jobs. */
  readonly label?: string;
  readonly commandId: string;
  readonly online: boolean;
  /** Optional orgId scope persisted on the deletion job for multi-org retries. */
  readonly orgId?: string;
};

export type OrgComputerWipeStatusValue = "wiped" | "waiting to connect";

export type OrgComputerWipeStatus = {
  readonly runnerId: string;
  readonly label: string;
  readonly status: OrgComputerWipeStatusValue;
};

export type ScheduleAndRevokeOrgRunnersResult = {
  readonly revokedCount: number;
  readonly scheduledComputers: readonly ScheduledComputerWipe[];
};

export type UpstreamOAuthRevocationWarning = {
  readonly accountId: string;
  readonly providerId: string;
  readonly reason: string;
  readonly actionRequired: string;
};

export type UpstreamOAuthRevocationResult = {
  readonly attempted: boolean;
  readonly revoked: boolean;
  readonly warnings: readonly UpstreamOAuthRevocationWarning[];
};

type StoredRunnerRow = {
  readonly id?: unknown;
  readonly label?: unknown;
  readonly tokenHash?: unknown;
  readonly lastSeenAt?: unknown;
  readonly revokedAt?: unknown;
  [key: string]: unknown;
};

type StoredConnectionAccount = {
  readonly id?: unknown;
  readonly providerId?: unknown;
  readonly authMethod?: unknown;
  readonly handle?: unknown;
  readonly providerAccountId?: unknown;
  readonly email?: unknown;
  readonly status?: unknown;
};

const RUNNER_ID_RE = /^rnr_[0-9a-f]{16}$/;
const REVOCATION_TIMEOUT_MS = 10_000;
const DEFAULT_K8S_SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";

export function pendingOrgWipeFilePath(runnerId: string, env: NodeJS.ProcessEnv): string {
  return join(resolveStateHome(env), "Dashboard", "runner-pending-org-wipe", `${runnerId}.json`);
}

function runnerIsOnlineAt(lastSeenAt: unknown, revokedAt: unknown, nowMs: number): boolean {
  if (revokedAt) return false;
  if (typeof lastSeenAt !== "string" || !lastSeenAt.trim()) return false;
  const seenMs = Date.parse(lastSeenAt);
  if (!Number.isFinite(seenMs)) return false;
  return nowMs - seenMs <= RUNNER_ONLINE_WINDOW_MS && nowMs - seenMs >= 0;
}

/**
 * Discover all active (non-revoked) paired computers for `orgId` and merge them
 * with any previously persisted `existing` computer entries for `orgId` (keeping
 * each already-persisted `runnerId`'s original `commandId`, `label`, and `online`
 * flag so retries after a crash-after-revoke never lose computers or rotate
 * `commandId`s).
 */
export const discoverOrgRunnersForDeletionEffect = (input: {
  readonly orgId: string;
  readonly existing?: readonly ScheduledComputerWipe[];
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<readonly ScheduledComputerWipe[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const home = resolveStateHome(env);
    const orgHome = yield* resolveContainedOrgHomeEffect({ home, orgId: input.orgId }).pipe(
      Effect.mapError((err) => new Error(err.detail ?? `invalid org id (${err.reason})`))
    );
    const runnersPath = join(orgHome, "Dashboard", "runners.json");

    const rawStore = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(runnersPath, env),
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error(`failed to read runners store: ${String(cause)}`),
    });

    const byRunnerId = new Map<string, ScheduledComputerWipe>();
    for (const prev of input.existing ?? []) {
      if (prev.orgId && prev.orgId !== input.orgId) continue;
      byRunnerId.set(prev.runnerId, { ...prev, orgId: prev.orgId ?? input.orgId });
    }

    if (!rawStore) {
      return [...byRunnerId.values()];
    }

    const runnersList = Array.isArray(rawStore.runners)
      ? (rawStore.runners as StoredRunnerRow[])
      : [];
    for (const row of runnersList) {
      if (
        !row ||
        typeof row !== "object" ||
        row.revokedAt ||
        typeof row.id !== "string" ||
        !RUNNER_ID_RE.test(row.id) ||
        typeof row.tokenHash !== "string" ||
        row.tokenHash.length === 0
      ) {
        continue;
      }
      if (byRunnerId.has(row.id)) continue;
      const label =
        typeof row.label === "string" && row.label.trim() ? row.label.trim() : "Computer";
      const online = runnerIsOnlineAt(row.lastSeenAt, row.revokedAt, nowMs);
      byRunnerId.set(row.id, {
        orgId: input.orgId,
        runnerId: row.id,
        label,
        commandId: `cmd_wipe_${randomBytes(8).toString("hex")}`,
        online,
      });
    }

    return [...byRunnerId.values()];
  });

/**
 * Schedule `org.purge_local` for every paired non-revoked computer in `orgId`
 * (persisting durable `Dashboard/runner-pending-org-wipe/<runnerId>.json` with
 * 12-month TTL + enqueuing immediately onto online runners' channels) and
 * revoke all runners + pairing codes in `Dashboard/runners.json`.
 *
 * When `prediscoveredComputers` is supplied (saved onto `AccountDeletionJob`
 * before revoking), reuses those exact `commandId`s and preserves the full list
 * even on retry after a crash between revoking `runners.json` and saving step
 * completion.
 *
 * Fails closed on any read/write/revoke error so `AccountDeletionService` marks
 * the `runners` step failed and keeps the deletion job incomplete & resumable.
 */
export const scheduleAndRevokeOrgRunnersEffect = (input: {
  readonly orgId: string;
  readonly prediscoveredComputers?: readonly ScheduledComputerWipe[];
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<ScheduleAndRevokeOrgRunnersResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const expiresAtIso = new Date(nowMs + PENDING_ORG_WIPE_TTL_MS).toISOString();
    const home = resolveStateHome(env);
    const orgHome = yield* resolveContainedOrgHomeEffect({ home, orgId: input.orgId }).pipe(
      Effect.mapError((err) => new Error(err.detail ?? `invalid org id (${err.reason})`))
    );
    const runnersPath = join(orgHome, "Dashboard", "runners.json");

    const rawStore = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(runnersPath, env),
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error(`failed to read runners store: ${String(cause)}`),
    });

    const prediscoveredById = new Map<string, ScheduledComputerWipe>();
    for (const prev of input.prediscoveredComputers ?? []) {
      if (prev.orgId && prev.orgId !== input.orgId) continue;
      prediscoveredById.set(prev.runnerId, { ...prev, orgId: prev.orgId ?? input.orgId });
    }

    if (!rawStore) {
      const preserved = [...prediscoveredById.values()];
      return { revokedCount: preserved.length, scheduledComputers: preserved };
    }
    const runnersList = Array.isArray(rawStore.runners)
      ? (rawStore.runners as StoredRunnerRow[])
      : [];
    const activeRunners = runnersList.filter(
      (row) =>
        row &&
        typeof row === "object" &&
        !row.revokedAt &&
        typeof row.id === "string" &&
        RUNNER_ID_RE.test(row.id) &&
        typeof row.tokenHash === "string" &&
        row.tokenHash.length > 0
    );

    const scheduledById = new Map<string, ScheduledComputerWipe>(prediscoveredById);
    for (const runner of activeRunners) {
      const runnerId = runner.id as string;
      const existing = scheduledById.get(runnerId);
      const label =
        existing?.label ??
        (typeof runner.label === "string" && runner.label.trim()
          ? runner.label.trim()
          : "Computer");
      const tokenHash = runner.tokenHash as string;
      const online =
        existing?.online ?? runnerIsOnlineAt(runner.lastSeenAt, runner.revokedAt, nowMs);
      const commandId = existing?.commandId ?? `cmd_wipe_${randomBytes(8).toString("hex")}`;
      const seq = 1;
      const envelope: ConsoleToRunnerEnvelope = {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: "__org_purge__",
        seq,
        at: nowIso,
        event: {
          type: "org.purge_local",
          orgId: input.orgId,
          reason: "Organization deleted.",
        },
      };
      const pendingRecord: PendingOrgWipeRecord = {
        version: 1,
        runnerId,
        orgId: input.orgId,
        tokenHash,
        seq,
        commandId,
        createdAt: nowIso,
        expiresAt: expiresAtIso,
        envelope,
      };
      const pendingPath = pendingOrgWipeFilePath(runnerId, env);
      yield* Effect.tryPromise({
        try: () => writeJsonObjectFileAtomic(pendingPath, pendingRecord, { env, mode: 0o600 }),
        catch: (cause) =>
          cause instanceof Error
            ? cause
            : new Error(`failed to write pending org wipe for ${runnerId}: ${String(cause)}`),
      });

      if (online) {
        const commandsPath = join(
          orgHome,
          "Dashboard",
          "runner-channel",
          runnerId,
          "commands.json"
        );
        // Best-effort direct enqueue for an in-flight long-poll; durable pending wipe
        // record above guarantees delivery even if the org channel is already busy/gone.
        yield* Effect.tryPromise({
          try: () =>
            updateJsonObject(
              commandsPath,
              (current) => {
                const nextSeq =
                  typeof current?.nextSeq === "number" && current.nextSeq >= 1
                    ? current.nextSeq
                    : 1;
                const existingCommands = Array.isArray(current?.commands) ? current.commands : [];
                const alreadyQueued = existingCommands.some(
                  (row) =>
                    row &&
                    typeof row === "object" &&
                    (row as { commandId?: unknown }).commandId === commandId
                );
                if (alreadyQueued) {
                  return current ?? { nextSeq, commands: existingCommands };
                }
                const queued = {
                  seq: nextSeq,
                  commandId,
                  sessionId: envelope.sessionId,
                  createdAt: nowIso,
                  expiresAt: "9999-12-31T00:00:00.000Z",
                  persist: true,
                  envelope: { ...envelope, seq: nextSeq },
                };
                return {
                  ...(current ?? {}),
                  nextSeq: nextSeq + 1,
                  commands: [...existingCommands, queued],
                };
              },
              env
            ).then(() => undefined),
          catch: () => undefined,
        }).pipe(Effect.catch(() => Effect.void));
      }

      scheduledById.set(runnerId, { orgId: input.orgId, runnerId, label, commandId, online });
    }

    let revokedNow = 0;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          runnersPath,
          (current) => {
            revokedNow = 0;
            const list = Array.isArray(current?.runners)
              ? (current.runners as StoredRunnerRow[])
              : [];
            const updated = list.map((row) => {
              if (!row || typeof row !== "object" || row.revokedAt) return row;
              revokedNow += 1;
              return { ...row, revokedAt: nowIso };
            });
            return { runners: updated, pairingCodes: [] };
          },
          env
        ).then(() => undefined),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(`failed to revoke runners: ${String(cause)}`),
    });

    const scheduledComputers = [...scheduledById.values()];
    return {
      revokedCount: Math.max(revokedNow, scheduledComputers.length),
      scheduledComputers,
    };
  });

/**
 * Resolve per-computer wipe status (`"wiped"` once the computer confirmed its
 * exact `commandId` and the pending wipe record was cleared, otherwise
 * `"waiting to connect"`).
 */
export const resolveOrgComputerWipeStatusesEffect = (input: {
  readonly computers: readonly ScheduledComputerWipe[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly OrgComputerWipeStatus[], never> =>
  Effect.promise(async () => {
    const env = input.env ?? process.env;
    const out: OrgComputerWipeStatus[] = [];
    for (const computer of input.computers) {
      let stillPending: boolean;
      try {
        const raw = await readJsonObjectFile(pendingOrgWipeFilePath(computer.runnerId, env), env);
        stillPending = Boolean(raw && raw.commandId === computer.commandId);
      } catch {
        stillPending = true;
      }
      out.push({
        runnerId: computer.runnerId,
        label: computer.label ?? computer.runnerId,
        status: stillPending ? "waiting to connect" : "wiped",
      });
    }
    return out;
  });

/**
 * Hourly cleanup sweep: remove `Dashboard/runner-pending-org-wipe/<runnerId>.json`
 * records older than 12 months (365 days) across both Postgres (`org_id IS NULL`)
 * and disk `$CLAWQL_HOME/Dashboard/runner-pending-org-wipe/`.
 */
export const sweepExpiredPendingOrgWipesEffect = (input?: {
  readonly nowMs?: number;
  readonly ttlMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly expiredCount: number; readonly removedRunnerIds: readonly string[] },
  Error
> =>
  Effect.tryPromise({
    try: async () => {
      const env = input?.env ?? process.env;
      const nowMs = input?.nowMs ?? Date.now();
      const ttlMs = input?.ttlMs ?? PENDING_ORG_WIPE_TTL_MS;
      const home = resolveStateHome(env);
      const removedRunnerIds: string[] = [];

      const isRecordExpired = (raw: Record<string, unknown> | null): boolean => {
        if (!raw) return false;
        if (typeof raw.expiresAt === "string") {
          const expMs = Date.parse(raw.expiresAt);
          if (Number.isFinite(expMs)) return nowMs >= expMs;
        }
        if (typeof raw.createdAt === "string") {
          const createdMs = Date.parse(raw.createdAt);
          if (Number.isFinite(createdMs)) return nowMs - createdMs >= ttlMs;
        }
        return false;
      };

      const probePath = pendingOrgWipeFilePath("rnr_0000000000000000", env);
      if (stateSystemDatabaseUrl(env) && shouldUsePostgresJsonState(probePath, env)) {
        const rows = await listPostgresJsonObjectsByPrefix({
          orgId: null,
          pathPrefix: RUNNER_PENDING_WIPE_PREFIX,
          env,
        });
        for (const row of rows) {
          const absPath = join(home, row.path);
          if (!isRecordExpired(row.body)) {
            if ("label" in row.body) {
              const { label: _dropLabel, ...cleanBody } = row.body;
              await writeJsonObjectFileAtomic(absPath, cleanBody, { env, mode: 0o600 }).catch(
                () => undefined
              );
            }
            continue;
          }
          const deleted = await deleteJsonObjectFile(absPath, env);
          if (deleted) {
            const runnerId =
              typeof row.body.runnerId === "string"
                ? row.body.runnerId
                : row.path.slice(RUNNER_PENDING_WIPE_PREFIX.length).replace(/\.json$/, "");
            removedRunnerIds.push(runnerId);
          }
        }
        return { expiredCount: removedRunnerIds.length, removedRunnerIds };
      }

      const dir = join(home, "Dashboard", "runner-pending-org-wipe");
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return { expiredCount: 0, removedRunnerIds: [] };
        }
        throw err;
      }
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const abs = join(dir, name);
        let raw: Record<string, unknown> | null;
        try {
          raw = await readJsonObjectFile(abs, env);
        } catch {
          continue;
        }
        if (!isRecordExpired(raw)) {
          if (raw && "label" in raw) {
            const { label: _dropLabel, ...cleanBody } = raw;
            await writeJsonObjectFileAtomic(abs, cleanBody, { env, mode: 0o600 }).catch(
              () => undefined
            );
          }
          continue;
        }
        const deleted = await deleteJsonObjectFile(abs, env);
        if (deleted) {
          const runnerId =
            typeof raw?.runnerId === "string" ? raw.runnerId : name.replace(/\.json$/, "");
          removedRunnerIds.push(runnerId);
        }
      }
      return { expiredCount: removedRunnerIds.length, removedRunnerIds };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

function extractOAuthTokensFromPlaintext(plaintextSecret: string): {
  readonly accessToken: string | null;
  readonly refreshToken: string | null;
} {
  const trimmed = plaintextSecret.trim();
  if (!trimmed) return { accessToken: null, refreshToken: null };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        kind?: string;
        token?: { accessToken?: unknown; refreshToken?: unknown };
        accessToken?: unknown;
        refreshToken?: unknown;
      };
      const tok = parsed.token ?? parsed;
      const accessToken =
        typeof tok.accessToken === "string" && tok.accessToken.trim()
          ? tok.accessToken.trim()
          : null;
      const refreshToken =
        typeof tok.refreshToken === "string" && tok.refreshToken.trim()
          ? tok.refreshToken.trim()
          : null;
      if (accessToken || refreshToken) {
        return { accessToken, refreshToken };
      }
    } catch {
      // Fall through to raw string.
    }
  }
  return { accessToken: trimmed, refreshToken: null };
}

function manualRevocationGuidance(providerId: string): string {
  const id = providerId.toLowerCase();
  if (id === "google") {
    return "Revoke the app grant manually in your Google Account third-party access settings if no other organization uses it.";
  }
  if (id === "github") {
    return "Revoke the OAuth token manually in your GitHub Settings -> Applications / Developer settings.";
  }
  if (id === "slack" || id === "slack_user") {
    return "Revoke the app token manually in your Slack workspace app management settings.";
  }
  return `Revoke any upstream grant manually in your ${providerId} account settings.`;
}

function normalizedGoogleIdentifiers(account: {
  readonly providerAccountId?: string | null;
  readonly email?: string | null;
  readonly handle?: string | null;
}): string[] {
  const ids = new Set<string>();
  for (const raw of [account.providerAccountId, account.email, account.handle]) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim().toLowerCase();
    // Ignore generic placeholder handles like "Google (OAuth)" unless paired with a real account id/email.
    if (
      !cleaned ||
      cleaned === "google" ||
      cleaned === "google (oauth)" ||
      cleaned === "google account"
    ) {
      continue;
    }
    ids.add(cleaned);
  }
  return [...ids];
}

/**
 * Check whether ANY other organization currently has the same Google account
 * connected (`providerAccountId` / `email` / `handle`) so revoking one org's
 * Google token doesn't accidentally break another org's live connection (Fix 4).
 */
export async function isGoogleAccountConnectedInAnotherOrg(input: {
  readonly orgId: string;
  readonly providerAccountId?: string | null;
  readonly email?: string | null;
  readonly handle?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const targets = new Set(normalizedGoogleIdentifiers(input));
  if (targets.size === 0) return false;
  const currentOrgLower = input.orgId.trim().toLowerCase();
  const home = resolveStateHome(env);

  const accountMatches = (rawAccounts: unknown): boolean => {
    if (!Array.isArray(rawAccounts)) return false;
    for (const item of rawAccounts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as StoredConnectionAccount;
      if (typeof rec.providerId !== "string" || rec.providerId.trim().toLowerCase() !== "google") {
        continue;
      }
      const otherIds = normalizedGoogleIdentifiers({
        providerAccountId: typeof rec.providerAccountId === "string" ? rec.providerAccountId : null,
        email: typeof rec.email === "string" ? rec.email : null,
        handle: typeof rec.handle === "string" ? rec.handle : null,
      });
      if (otherIds.some((id) => targets.has(id))) {
        return true;
      }
    }
    return false;
  };

  // 1. Check Postgres org account files if system Postgres state is configured.
  const probeAccountsPath = join(home, "orgs", input.orgId, "Connections", "accounts.json");
  if (stateSystemDatabaseUrl(env) && shouldUsePostgresJsonState(probeAccountsPath, env)) {
    try {
      const relPaths = await listPostgresJsonStatePaths(env);
      for (const rel of relPaths) {
        const m = /^orgs\/([^/]+)\/Connections\/accounts\.json$/.exec(rel);
        if (!m?.[1]) continue;
        if (m[1].trim().toLowerCase() === currentOrgLower) continue;
        const doc = await readJsonObjectFile(join(home, rel), env).catch(() => null);
        if (doc && accountMatches(doc.accounts)) return true;
      }
    } catch {
      // Fall through to disk scan as well.
    }
  }

  // 2. Scan disk `$CLAWQL_HOME/orgs/*/Connections/accounts.json`.
  try {
    const orgDirs = await readdir(join(home, "orgs"));
    for (const dirName of orgDirs) {
      if (!dirName || dirName.startsWith(".")) continue;
      if (dirName.trim().toLowerCase() === currentOrgLower) continue;
      const abs = join(home, "orgs", dirName, "Connections", "accounts.json");
      const doc = await readJsonObjectFile(abs, env).catch(() => null);
      if (doc && accountMatches(doc.accounts)) return true;
    }
  } catch {
    // Missing orgs dir -> no other orgs.
  }

  return false;
}

/**
 * Best-effort upstream OAuth token revocation for Google, GitHub, and Slack
 * (T35 Decision 11 + Review Fix 4):
 * - STRICTLY `authMethod === "oauth_code"` only (never pasted API keys/bot tokens).
 * - GitHub revokes ONLY the single token (`DELETE /applications/{client_id}/token`, NEVER `/grant`).
 * - Google checks all other orgs for the same Google account and skips upstream revoke with a clear warning if shared.
 * - Never throws; callers MUST still delete local and Vault copies cleanly.
 */
export const revokeUpstreamOAuthTokenBestEffortEffect = (input: {
  readonly orgId?: string;
  readonly providerId: string;
  readonly accountId: string;
  readonly authMethod?: string;
  readonly handle?: string | null;
  readonly providerAccountId?: string | null;
  readonly email?: string | null;
  readonly plaintextSecret: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<UpstreamOAuthRevocationResult, never> =>
  Effect.promise(async (): Promise<UpstreamOAuthRevocationResult> => {
    // Review Fix 4: NEVER revoke pasted API keys, PATs, bot tokens, or client-credentials.
    if (input.authMethod !== "oauth_code") {
      return { attempted: false, revoked: false, warnings: [] };
    }

    const env = input.env ?? process.env;
    const fetchImpl = input.fetchImpl ?? fetch;
    const providerId = input.providerId.trim().toLowerCase();
    const isSupported =
      providerId === "google" ||
      providerId === "github" ||
      providerId === "slack" ||
      providerId === "slack_user";

    if (!isSupported) {
      return { attempted: false, revoked: false, warnings: [] };
    }

    const warn = (reason: string, actionRequired?: string): UpstreamOAuthRevocationResult => {
      const warning: UpstreamOAuthRevocationWarning = {
        accountId: input.accountId,
        providerId,
        reason,
        actionRequired: actionRequired ?? manualRevocationGuidance(providerId),
      };
      console.warn(
        `[clawql-oauth-revoke] provider=${providerId} account=${input.accountId} warning=${reason}`
      );
      return { attempted: true, revoked: false, warnings: [warning] };
    };

    if (!input.plaintextSecret?.trim()) {
      return warn("stored OAuth token could not be decrypted for upstream revocation");
    }

    const { accessToken, refreshToken } = extractOAuthTokensFromPlaintext(input.plaintextSecret);
    const preferredToken = refreshToken || accessToken;
    if (!preferredToken) {
      return warn("stored credential contained no revocable OAuth token");
    }

    try {
      const signal = AbortSignal.timeout(REVOCATION_TIMEOUT_MS);

      if (providerId === "google") {
        // Review Fix 4: skip upstream Google revoke when another org still has this Google account connected.
        if (input.orgId?.trim()) {
          const sharedElsewhere = await isGoogleAccountConnectedInAnotherOrg({
            orgId: input.orgId,
            providerAccountId: input.providerAccountId,
            email: input.email,
            handle: input.handle,
            env,
          });
          if (sharedElsewhere) {
            return warn(
              "Skipped upstream Google revocation because another organization still has this Google account connected; deleted only this organization's local and Vault copies.",
              "No action needed while another organization uses this Google account; revoke manually in Google Account settings once all organizations disconnect."
            );
          }
        }
        const revokeUrl =
          env.CLAWQL_OAUTH_GOOGLE_REVOKE_URL?.trim() || "https://oauth2.googleapis.com/revoke";
        const res = await fetchImpl(revokeUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: preferredToken }).toString(),
          signal,
        });
        if (res.ok) {
          return { attempted: true, revoked: true, warnings: [] };
        }
        return warn(`Google OAuth revoke returned HTTP ${res.status}`);
      }

      if (providerId === "github") {
        const clientId =
          env.CLAWQL_OAUTH_GITHUB_CLIENT_ID?.trim() || env.GITHUB_OAUTH_CLIENT_ID?.trim() || "";
        const clientSecret =
          env.CLAWQL_OAUTH_GITHUB_CLIENT_SECRET?.trim() ||
          env.GITHUB_OAUTH_CLIENT_SECRET?.trim() ||
          "";
        if (!clientId || !clientSecret) {
          return warn(
            "GitHub OAuth app credentials are not configured; skipped upstream token revocation"
          );
        }
        const apiBase = (
          env.CLAWQL_OAUTH_GITHUB_API_URL?.trim() || "https://api.github.com"
        ).replace(/\/+$/, "");
        const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
        // Review Fix 4: revoke ONLY this single token via `/token` (NEVER `/grant`, which revokes across all orgs).
        const res = await fetchImpl(
          `${apiBase}/applications/${encodeURIComponent(clientId)}/token`,
          {
            method: "DELETE",
            headers: {
              authorization: `Basic ${basic}`,
              accept: "application/vnd.github+json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ access_token: accessToken ?? preferredToken }),
            signal,
          }
        );
        if (res.status === 200 || res.status === 204 || res.status === 404) {
          return { attempted: true, revoked: true, warnings: [] };
        }
        return warn(`GitHub OAuth token revoke returned HTTP ${res.status}`);
      }

      // Slack / slack_user
      const revokeUrl =
        env.CLAWQL_OAUTH_SLACK_REVOKE_URL?.trim() || "https://slack.com/api/auth.revoke";
      const res = await fetchImpl(revokeUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken ?? preferredToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
      });
      if (!res.ok) {
        return warn(`Slack OAuth revoke returned HTTP ${res.status}`);
      }
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (body.ok === true || body.error === "token_revoked") {
        return { attempted: true, revoked: true, warnings: [] };
      }
      return warn(`Slack auth.revoke failed (${body.error ?? "unknown_error"})`);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      return warn(`upstream revocation request failed: ${detail.slice(0, 160)}`);
    }
  });

async function readOrgSecretsMapForOAuthRevoke(
  orgId: string,
  orgHome: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch
): Promise<Record<string, string>> {
  const vaultAddr = env.VAULT_ADDR?.trim();
  if (vaultAddr) {
    try {
      const base = vaultAddr.replace(/\/+$/, "");
      let token = env.VAULT_TOKEN?.trim() || "";
      const role = env.VAULT_KUBERNETES_ROLE?.trim();
      if (role && !token) {
        const inlineJwt = env.VAULT_KUBERNETES_JWT?.trim();
        const jwt =
          inlineJwt ||
          (await readFile(
            env.VAULT_KUBERNETES_TOKEN_PATH?.trim() || DEFAULT_K8S_SA_TOKEN_PATH,
            "utf8"
          )
            .then((s) => s.trim())
            .catch(() => ""));
        if (jwt) {
          const mount = env.VAULT_KUBERNETES_AUTH_MOUNT?.trim() || "kubernetes";
          const loginRes = await fetchImpl(`${base}/v1/auth/${encodeURIComponent(mount)}/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ role, jwt }),
          });
          if (loginRes.ok) {
            const loginBody = (await loginRes.json()) as { auth?: { client_token?: string } };
            token = loginBody.auth?.client_token?.trim() || "";
          }
        }
      }
      if (token) {
        const res = await fetchImpl(
          `${base}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`,
          { headers: { "X-Vault-Token": token } }
        );
        if (res.ok) {
          const body = (await res.json()) as {
            data?: { data?: { secrets?: Record<string, string> } };
          };
          if (body.data?.data?.secrets && typeof body.data.data.secrets === "object") {
            return body.data.data.secrets;
          }
        }
      }
    } catch {
      // Fall through to disk secrets if Vault read failed during best-effort revocation.
    }
  }
  try {
    const raw = await readFile(join(orgHome, "vault", "connection-secrets.json"), "utf8");
    const parsed = JSON.parse(raw) as { secrets?: Record<string, string> };
    return parsed?.secrets && typeof parsed.secrets === "object" ? parsed.secrets : {};
  } catch {
    return {};
  }
}

/**
 * Best-effort upstream OAuth revocation for all `oauth_code` connections in an
 * organization, executed as the durable `oauth` step inside `AccountDeletionService`.
 */
export const revokeOrgUpstreamOAuthTokensBestEffortEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<
  {
    readonly revokedCount: number;
    readonly warnings: readonly UpstreamOAuthRevocationWarning[];
  },
  never
> =>
  Effect.promise(async () => {
    const env = input.env ?? process.env;
    const fetchImpl = input.fetchImpl ?? fetch;
    const home = resolveStateHome(env);
    let orgHome: string;
    try {
      orgHome = Effect.runSync(resolveContainedOrgHomeEffect({ home, orgId: input.orgId }));
    } catch {
      return { revokedCount: 0, warnings: [] };
    }
    const accountsDoc = await readJsonObjectFile(
      join(orgHome, "Connections", "accounts.json"),
      env
    ).catch(() => null);
    const accounts = Array.isArray(accountsDoc?.accounts)
      ? (accountsDoc.accounts as StoredConnectionAccount[])
      : [];
    const oauthAccounts = accounts.filter(
      (a) =>
        a &&
        typeof a === "object" &&
        a.authMethod === "oauth_code" &&
        typeof a.id === "string" &&
        typeof a.providerId === "string"
    );
    if (oauthAccounts.length === 0) {
      return { revokedCount: 0, warnings: [] };
    }
    const secrets = await readOrgSecretsMapForOAuthRevoke(input.orgId, orgHome, env, fetchImpl);
    let revokedCount = 0;
    const warnings: UpstreamOAuthRevocationWarning[] = [];
    for (const account of oauthAccounts) {
      const accountId = account.id as string;
      const providerId = account.providerId as string;
      const cipher = secrets[accountId];
      let plaintextSecret: string | null = null;
      if (cipher) {
        try {
          plaintextSecret = decryptConnectionSecret(cipher, env, {
            orgId: input.orgId,
            accountId,
          });
        } catch {
          plaintextSecret = null;
        }
      }
      const res = await Effect.runPromise(
        revokeUpstreamOAuthTokenBestEffortEffect({
          orgId: input.orgId,
          providerId,
          accountId,
          authMethod: "oauth_code",
          handle: typeof account.handle === "string" ? account.handle : null,
          providerAccountId:
            typeof account.providerAccountId === "string" ? account.providerAccountId : null,
          email: typeof account.email === "string" ? account.email : null,
          plaintextSecret,
          env,
          fetchImpl,
        })
      );
      if (res.revoked) revokedCount += 1;
      warnings.push(...res.warnings);
    }
    return { revokedCount, warnings };
  });
