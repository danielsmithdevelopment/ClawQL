/**
 * Cascade account deletion as a resumable job across five systems
 * (keys, org, Stripe, vault, Supabase). Identity + WORM complete only after
 * every system step succeeds. ACCOUNT_DELETED is written once.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createIssuedApiKeyStore,
  IdentityStoreService,
  IssuedApiKeyStoreService,
} from "clawql-auth";
import {
  COMPANY_DATA_REGISTRY,
  COMPANY_DATA_REGISTRY_VERSION,
  HASH_CHAIN_GENESIS,
  OrgIdPathError,
  appendOrgDeleteCompleteAuditPostgresEffect,
  assertRegisteredCompanyDataStoreIds,
  deletePendingExecutionsForOrgEffect,
  deletePostgresOrgStateRows,
  deleteSyncBucketOrgPrefixEffect,
  destroyOrgAuditKeyEffect,
  destroyOrgConnectionSecretsMetadataEffect,
  getOrCreateOrgAuditKeyEffect,
  getRegistryCoverageForOrgDelete,
  recordErasedOrgTombstoneEffect,
  resolveContainedOrgHomeEffect,
  resolveContainedOrgSubpathEffect,
  sanitizeOrgIdEffect,
  scrubDiskSystemStateForErasedOrg,
  scrubPostgresSystemStateForErasedOrg,
  sealEncryptedAuditChainRecord,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
} from "clawql-core";
import { Context, Data, Effect, Layer } from "effect";
import { SupabaseAuthService } from "clawql-supabase";
import { buildAccountDeletedEntry } from "../audit/events.js";
import { resolveClawqlHome } from "../config/paths.js";
import { OrgCreditsService, type OrgRecord } from "../credits/org.js";
import { PaymentError } from "../errors/payment-errors.js";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import { StripeBillingService } from "../stripe/stripe-billing-service.js";
import { StripeNotConfigured } from "../stripe/stripe-errors.js";
import {
  ACCOUNT_DELETION_STEPS,
  AccountDeletionJobStoreError,
  AccountDeletionJobStoreService,
  accountDeletionSystemsCompleteEffect,
  emptyAccountDeletionStepsEffect,
  generateAccountDeletionJobIdEffect,
  isAccountDeletionJobIdEffect,
  stripCompletedJobScheduledComputerLabels,
  type AccountDeletionJob,
  type AccountDeletionScope,
  type AccountDeletionStepId,
  type AccountDeletionStepState,
} from "./account-deletion-job-store.js";
import {
  discoverOrgRunnersForDeletionEffect,
  resolveOrgComputerWipeStatusesEffect,
  revokeOrgUpstreamOAuthTokensBestEffortEffect,
  scheduleAndRevokeOrgRunnersEffect,
  type OrgComputerWipeStatus,
  type ScheduledComputerWipe,
  type UpstreamOAuthRevocationWarning,
} from "./org-deletion-side-effects.js";
import {
  transitionAccountDeletionJob,
  transitionAccountDeletionStep,
  type AccountDeletionJobIllegalTransition,
  type AccountDeletionStepEvent,
  type AccountDeletionStepIllegalTransition,
} from "./account-deletion-transition.js";

export class AccountDeletionError extends Data.TaggedError("AccountDeletionError")<{
  readonly reason: string;
  readonly code?: string;
  readonly orgIds?: readonly string[];
  readonly cause?: unknown;
}> {}

export class AccountDeletionIncompleteError extends Data.TaggedError(
  "AccountDeletionIncompleteError"
)<{
  readonly reason: string;
  readonly job: AccountDeletionJob;
}> {}

export type NatsOrgPurgeResult = {
  readonly status: "purged" | "skipped" | "unavailable";
  readonly stream: string;
  readonly purgedCount: number;
  readonly filters: readonly string[];
  readonly warning?: string;
};

/**
 * Best-effort JetStream purge of an erased organization's subjects in
 * `CLAWQL_EVENTS` via `$JS.API.STREAM.PURGE.<stream>` (T35 step 9).
 *
 * When `NATS_URL` and `CLAWQL_NATS_URL` are unset, returns `status: "skipped"`.
 * When NATS or the stream is unreachable, returns `status: "unavailable"` with
 * an accurate 7-day retention disclosure warning instead of blocking deletion.
 */
export const purgeNatsOrgEventsBestEffortEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly requestPurge?: (
    subject: string,
    payload: { readonly filter: string }
  ) => Promise<{ readonly success?: boolean; readonly purged?: number }>;
}): Effect.Effect<NatsOrgPurgeResult, never> =>
  Effect.promise(async (): Promise<NatsOrgPurgeResult> => {
    const env = input.env ?? process.env;
    const stream = env.CLAWQL_EVENTS_NATS_STREAM?.trim() || "CLAWQL_EVENTS";
    const root = env.CLAWQL_EVENTS_NATS_ROOT?.trim() || "clawql.events";
    // Same order as the publisher in `src/mcp/mcp-events-jetstream.ts`.
    const url = env.NATS_URL?.trim() || env.CLAWQL_NATS_URL?.trim();
    const orgId = input.orgId.trim();
    const orgLower = orgId.toLowerCase();
    // Subjects are `<root>.<event name>.<org>`, and event names have two parts, for example
    // `notification.sent`. A `*` matches one part only.
    const filters = Array.from(
      new Set([
        `${root}.*.*.${orgId}`,
        `${root}.*.*.${orgLower}`,
        `${root}.*.${orgId}`,
        `${root}.*.${orgLower}`,
        `${root}.${orgId}.>`,
        `${root}.${orgLower}.>`,
      ])
    );

    if (!input.requestPurge && !url) {
      return {
        status: "skipped",
        stream,
        purgedCount: 0,
        filters,
      };
    }

    const purgeSubject = `$JS.API.STREAM.PURGE.${stream}`;
    try {
      if (input.requestPurge) {
        let purgedCount = 0;
        for (const filter of filters) {
          const resp = await input.requestPurge(purgeSubject, { filter });
          if (typeof resp?.purged === "number" && Number.isFinite(resp.purged)) {
            purgedCount += resp.purged;
          }
        }
        return { status: "purged", stream, purgedCount, filters };
      }

      const nats = await import("nats");
      const user = env.CLAWQL_NATS_USER?.trim();
      const pass = env.CLAWQL_NATS_PASS?.trim();
      const token = env.CLAWQL_NATS_TOKEN?.trim();
      const credsFile = env.CLAWQL_NATS_CREDS_FILE?.trim();
      const nc = await nats.connect({
        servers: url!,
        ...(user && pass
          ? { user, pass }
          : token
            ? { token }
            : credsFile
              ? { authenticator: nats.credsAuthenticator(await readFile(credsFile)) }
              : {}),
        ...(/^(tls|wss):/.test(url!) ? { tls: {} } : {}),
        timeout: 5_000,
        maxReconnectAttempts: 0,
      });
      try {
        const sc = nats.StringCodec();
        let purgedCount = 0;
        for (const filter of filters) {
          const msg = await nc.request(purgeSubject, sc.encode(JSON.stringify({ filter })), {
            timeout: 5_000,
          });
          const decoded = JSON.parse(sc.decode(msg.data)) as {
            success?: boolean;
            purged?: number;
            error?: { code?: number; description?: string };
          };
          if (decoded.error) {
            // 404 stream not found => nothing to purge.
            if (decoded.error.code === 404) continue;
            throw new Error(decoded.error.description || `NATS purge error ${decoded.error.code}`);
          }
          if (typeof decoded.purged === "number" && Number.isFinite(decoded.purged)) {
            purgedCount += decoded.purged;
          }
        }
        return { status: "purged", stream, purgedCount, filters };
      } finally {
        await nc.close().catch(() => undefined);
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      return {
        status: "unavailable",
        stream,
        purgedCount: 0,
        filters,
        warning: `NATS JetStream purge for ${stream} was unavailable (${detail.slice(0, 160)}); operational events expire automatically after 7 days.`,
      };
    }
  });

export type DeleteAccountInput = {
  readonly clawqlUserId?: string;
  readonly jobId?: string;
  readonly correlationId?: string;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * `org` — erase only `orgId` (billing admin required). Does not delete identity/Supabase.
   * `account` — delete identity; destroy only orgs where the user is the sole active member
   * (and sole billing admin). Sole admin with teammates must transfer admin or delete the org first.
   * Default: `org` when `orgId` is set, otherwise `account`.
   */
  readonly scope?: AccountDeletionScope;
  /** Required for `scope: "org"`. Ignored for account scope. */
  readonly orgId?: string;
  /**
   * When true for `scope: "account"`, refuse deleting a 1-person org automatically unless
   * the caller explicitly confirmed company deletion (returns `sole_member_company_confirmation_required`).
   */
  readonly requireSoleOrgConfirmation?: boolean;
  /** Optional fetch implementation override (used by tests for upstream OAuth revocation). */
  readonly fetchImpl?: typeof fetch;
};

const mapOrgIdPathError = (err: OrgIdPathError): AccountDeletionError =>
  new AccountDeletionError({
    reason: err.detail ?? `invalid org id for erasure (${err.reason})`,
    cause: err,
  });

/**
 * Org durable-data root for erasure: `$CLAWQL_HOME/orgs/<orgId>` after sanitize +
 * containment (never bare home; never path escape).
 */
export const resolveOrgDataRootEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, AccountDeletionError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const home = resolveClawqlHome(env);
    return yield* resolveContainedOrgHomeEffect({ home, orgId: input.orgId }).pipe(
      Effect.mapError(mapOrgIdPathError)
    );
  });

const destroyOrgVaultConnectionSecretsEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, AccountDeletionError> =>
  destroyOrgConnectionSecretsMetadataEffect(orgId, env).pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) =>
        new AccountDeletionError({
          reason: `failed to destroy Vault secrets for org ${orgId}: ${cause.reason}`,
          cause,
        })
    )
  );

const appendOrgDeleteCompleteFileAuditEffect = (input: {
  readonly orgId: string;
  readonly recordId: string;
  readonly auditChainPath: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<void, AccountDeletionError> =>
  Effect.gen(function* () {
    const existingRaw = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await readFile(input.auditChainPath, "utf8");
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
          throw err;
        }
      },
      catch: (cause) =>
        new AccountDeletionError({
          reason: `failed to inspect local audit chain for org ${input.orgId}`,
          cause,
        }),
    });
    if (existingRaw === null) return;

    const lines = existingRaw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    let lastSeq = 0;
    let lastHash = HASH_CHAIN_GENESIS;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as {
          id?: unknown;
          entryId?: unknown;
          action?: unknown;
          seq?: unknown;
          hash?: unknown;
        };
        if (
          (parsed.id === input.recordId || parsed.entryId === input.recordId) &&
          parsed.action === "org.delete_complete"
        ) {
          return;
        }
        if (typeof parsed.seq === "number" && typeof parsed.hash === "string") {
          lastSeq = parsed.seq;
          lastHash = parsed.hash;
        }
      } catch {
        // Ignore unparseable lines here; verifier will flag corruption.
      }
    }

    const key = yield* getOrCreateOrgAuditKeyEffect(input.orgId, input.env, {
      allowCreateForDeleteComplete: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AccountDeletionError({
            reason: `failed to resolve audit key for org.delete_complete (${input.orgId}): ${cause.reason}`,
            cause,
          })
      )
    );
    const writtenAt = new Date().toISOString();
    const sealed = sealEncryptedAuditChainRecord({
      id: input.recordId,
      orgId: input.orgId,
      time: writtenAt.slice(11, 19),
      action: "org.delete_complete",
      tone: "danger",
      // ZERO personal details on final deletion marker.
      actor: "",
      outcome: "",
      writtenAt,
      seq: lastSeq + 1,
      prevHash: lastHash,
      key,
    });
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(input.auditChainPath), { recursive: true });
        await appendFile(input.auditChainPath, `${JSON.stringify(sealed)}\n`, {
          encoding: "utf8",
          flag: "a",
        });
      },
      catch: (cause) =>
        new AccountDeletionError({
          reason: `failed to append org.delete_complete audit entry for org ${input.orgId}`,
          cause,
        }),
    });
  });

const wipeOrgRootPreservingAuditChainIfPresentEffect = (
  orgRoot: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, AccountDeletionError> =>
  Effect.gen(function* () {
    const auditChainPath = join(orgRoot, "Dashboard", "audit-chain.jsonl");
    const keepAuditFile = yield* Effect.tryPromise({
      try: async () => {
        if (stateDatabaseUrl(env)) return false;
        try {
          const info = await stat(auditChainPath);
          return info.isFile();
        } catch {
          return false;
        }
      },
      catch: (cause) =>
        new AccountDeletionError({ reason: `failed to stat org data at ${orgRoot}`, cause }),
    });

    if (!keepAuditFile) {
      yield* wipePathEffect(orgRoot);
      return;
    }

    // Wipe every file and directory under orgRoot EXCEPT Dashboard/audit-chain.jsonl
    // so the encrypted append-only local hash chain stays intact and verifiable.
    yield* Effect.tryPromise({
      try: async () => {
        const entries = await readdir(orgRoot).catch((cause: unknown) => {
          if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return [] as string[];
          throw cause;
        });
        for (const name of entries) {
          const child = join(orgRoot, name);
          if (name !== "Dashboard") {
            await rm(child, { recursive: true, force: false });
            continue;
          }
          const dashEntries = await readdir(child).catch((cause: unknown) => {
            if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return [] as string[];
            throw cause;
          });
          for (const dashName of dashEntries) {
            if (dashName === "audit-chain.jsonl") continue;
            await rm(join(child, dashName), { recursive: true, force: false });
          }
        }
      },
      catch: (cause) =>
        new AccountDeletionError({
          reason: `failed to erase org data at ${orgRoot}`,
          cause,
        }),
    });
  });

const wipePathEffect = (absPath: string): Effect.Effect<void, AccountDeletionError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        await rm(absPath, { recursive: true, force: false });
      } catch (cause: unknown) {
        const code = (cause as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return;
        throw cause;
      }
    },
    catch: (cause) =>
      new AccountDeletionError({
        reason: `failed to erase org data at ${absPath}`,
        cause,
      }),
  });

const tenantAliases = (userId: string, subjects: readonly string[] = []): string[] => {
  const ids = new Set<string>();
  const primary = userId.trim();
  if (primary) ids.add(primary);
  for (const subject of subjects) {
    const id = subject.trim();
    if (id) ids.add(id);
  }
  return [...ids];
};

const isBillingAdmin = (
  org: OrgRecord,
  userId: string,
  subjects: readonly string[] = []
): boolean => {
  const ids = tenantAliases(userId, subjects);
  if (ids.some((id) => org.billingAdminTenantIds.includes(id))) return true;
  return org.members.some(
    (m) => m.status === "active" && m.orgRole === "billing_admin" && ids.includes(m.memberTenantId)
  );
};

const isSoleBillingAdmin = (
  org: OrgRecord,
  userId: string,
  subjects: readonly string[] = []
): boolean => {
  if (!isBillingAdmin(org, userId, subjects)) return false;
  const adminIds = new Set<string>([
    ...org.billingAdminTenantIds,
    ...org.members
      .filter((m) => m.status === "active" && m.orgRole === "billing_admin")
      .map((m) => m.memberTenantId),
  ]);
  const aliases = new Set(tenantAliases(userId, subjects));
  return adminIds.size === 1 && [...adminIds].every((id) => aliases.has(id));
};

const isSoleActiveMember = (
  org: OrgRecord,
  userId: string,
  subjects: readonly string[] = []
): boolean => {
  const aliases = new Set(tenantAliases(userId, subjects));
  const active = org.members.filter((m) => m.status === "active");
  if (active.length !== 1) return false;
  return aliases.has(active[0]?.memberTenantId ?? "");
};

/** Destroy only when sole billing admin AND sole active member. */
const mayAutoDestroyOrg = (
  org: OrgRecord,
  userId: string,
  subjects: readonly string[] = []
): boolean =>
  isSoleBillingAdmin(org, userId, subjects) && isSoleActiveMember(org, userId, subjects);

const jobScope = (job: AccountDeletionJob): AccountDeletionScope => job.scope ?? "account";

export type DeleteAccountRegistryCoverage = {
  readonly registryVersion: string;
  readonly executedStoreIds: readonly string[];
  readonly keptWithDisclosureIds: readonly string[];
  readonly immutableTombstoneReplayIds: readonly string[];
};

export type DeleteAccountResult = {
  readonly jobId: string;
  readonly status: AccountDeletionJob["status"];
  /** Opaque job-scoped ref (not a hash of the user id). */
  readonly deletionRef: string;
  readonly orgsDeleted: number;
  readonly stripeCustomersDeleted: number;
  readonly supabaseUserDeleted: boolean;
  /** Org home trees erased (formerly `vaultNotesErased`). */
  readonly orgHomesErased: number;
  readonly keysRevoked: number;
  readonly runnersRevoked: number;
  /** Per-computer local-copy wipe status (`"wiped"` | `"waiting to connect"`). */
  readonly computers: readonly OrgComputerWipeStatus[];
  readonly onlineComputersNotified: readonly {
    readonly runnerId: string;
    readonly label: string;
  }[];
  readonly offlineComputersNotifiedOnReconnect: readonly {
    readonly runnerId: string;
    readonly label: string;
  }[];
  readonly upstreamRevocationWarnings: readonly UpstreamOAuthRevocationWarning[];
  readonly steps: AccountDeletionJob["steps"];
  readonly wormWritten: boolean;
  /** Canonical company data store registry coverage recorded for this deletion job (T35-2). */
  readonly registryCoverage: DeleteAccountRegistryCoverage;
};

const STEP_RUNNERS_STORE_IDS = assertRegisteredCompanyDataStoreIds([
  "state.org.runners",
  "runner.customer_computer_files",
  "state.sys.runner_pending_org_wipe",
]);

const STEP_OAUTH_STORE_IDS = assertRegisteredCompanyDataStoreIds(["ext.oauth_providers"]);

const STEP_KEYS_STORE_IDS = assertRegisteredCompanyDataStoreIds([
  "state.org.api_keys",
  "state.sys.issued_api_key_orgs",
]);

const STEP_ORG_STORE_IDS = assertRegisteredCompanyDataStoreIds([
  "state.org.org_credits",
  "state.sys.identities",
]);

const STEP_STRIPE_STORE_IDS = assertRegisteredCompanyDataStoreIds(["ext.stripe_billing"]);

const STEP_VAULT_STORE_IDS = assertRegisteredCompanyDataStoreIds([
  "pg.clawql_state",
  "pg.clawql_document_jobs",
  "pg.clawql_document_staging",
  "pg.pending_executions",
  "pg.clawql_erasure_tombstones",
  "obj.out_of_band_erasure_tombstones",
  "obj.team_vault_sync_bucket",
  "vault.hashicorp_connection_secrets",
  "state.sys.org_registries",
  "state.sys.terminal_cleanup_index",
  "state.sys.runner_channel_watch",
  "state.sys.automation_index",
  "state.sys.credits_per_org_files",
  "state.sys.payments_registries",
  "state.sys.idp_archive",
  "fs.memory_notes",
  "fs.documents_originals",
  "fs.documents_page_images",
  "fs.documents_staging",
  "fs.document_jobs_disk",
  "fs.crypto_shred_keys_and_path_map",
  "fs.local_sqlite_and_duckdb",
  "fs.vault_connection_and_provider_secrets",
  "fs.push_devices",
  "fs.console_sessions_and_challenges",
  "fs.automations_and_repos_and_acp",
  "fs.pending_and_density_bags",
  "fs.agent_checkpoints_and_workspaces",
  "state.org.sources_specs",
  "state.org.legacy_chats",
  ...COMPANY_DATA_REGISTRY.filter((e) => e.storageKind === "clawql_state_org").map((e) => e.id),
]);

const STEP_SUPABASE_STORE_IDS = assertRegisteredCompanyDataStoreIds(["ext.supabase_auth"]);

function computeExecutedRegistryStoreIds(job: AccountDeletionJob): readonly string[] {
  const executed: string[] = [];
  if (job.steps.runners.status === "completed") executed.push(...STEP_RUNNERS_STORE_IDS);
  if (job.steps.oauth.status === "completed") executed.push(...STEP_OAUTH_STORE_IDS);
  if (job.steps.keys.status === "completed") executed.push(...STEP_KEYS_STORE_IDS);
  if (job.steps.org.status === "completed") executed.push(...STEP_ORG_STORE_IDS);
  if (job.steps.stripe.status === "completed") executed.push(...STEP_STRIPE_STORE_IDS);
  if (job.steps.vault.status === "completed") executed.push(...STEP_VAULT_STORE_IDS);
  if (job.steps.supabase.status === "completed") executed.push(...STEP_SUPABASE_STORE_IDS);
  if (job.wormWritten) {
    executed.push("pg.payments_audit_worm", "vault.hashicorp_audit_key", "pg.clawql_audit_chain");
  }
  return assertRegisteredCompanyDataStoreIds(executed);
}

/** Opaque API-facing ref — HMAC of the deletion job id, not of the user id (audit 3.06). */
const deletionRefEffect = (jobId: string): Effect.Effect<string> =>
  Effect.sync(() => createHash("sha256").update(`deletion-ref:${jobId}`, "utf8").digest("hex"));

const nowIsoEffect = (): Effect.Effect<string> => Effect.sync(() => new Date().toISOString());

const stepDone = (state: AccountDeletionStepState): boolean =>
  state.status === "completed" || state.status === "skipped";

const mapJobIllegal = (err: AccountDeletionJobIllegalTransition): AccountDeletionError =>
  new AccountDeletionError({
    reason: `illegal account-deletion job transition: ${err.from}+${err.event}`,
    cause: err,
  });

const mapStepIllegal = (err: AccountDeletionStepIllegalTransition): AccountDeletionError =>
  new AccountDeletionError({
    reason: `illegal account-deletion step transition: ${err.from}+${err.event}`,
    cause: err,
  });

const stepEventForPatch = (
  status: AccountDeletionStepState["status"]
): AccountDeletionStepEvent | null => {
  switch (status) {
    case "completed":
      return { _tag: "Complete" };
    case "skipped":
      return { _tag: "Skip" };
    case "failed":
      return { _tag: "Fail" };
    case "pending":
      return null;
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
};

const resultFromJobEffect = (
  job: AccountDeletionJob,
  env?: NodeJS.ProcessEnv,
  scheduledOverride?: readonly ScheduledComputerWipe[]
): Effect.Effect<DeleteAccountResult> =>
  Effect.gen(function* () {
    const deletionRef = yield* deletionRefEffect(job.jobId);
    const orgCoverage = getRegistryCoverageForOrgDelete();
    const scheduled = scheduledOverride ?? job.steps.runners.scheduledComputers ?? [];
    const computers = yield* resolveOrgComputerWipeStatusesEffect({
      computers: scheduled,
      env: env ?? process.env,
    });
    const onlineComputersNotified = scheduled
      .filter((c) => c.online)
      .map((c) => ({ runnerId: c.runnerId, label: c.label ?? c.runnerId }));
    const offlineComputersNotifiedOnReconnect = scheduled
      .filter((c) => !c.online)
      .map((c) => ({ runnerId: c.runnerId, label: c.label ?? c.runnerId }));
    return {
      jobId: job.jobId,
      status: job.status,
      deletionRef,
      orgsDeleted: job.steps.org.orgsDeleted ?? job.orgIds.length,
      stripeCustomersDeleted: job.steps.stripe.stripeCustomersDeleted ?? 0,
      supabaseUserDeleted: job.steps.supabase.supabaseUserDeleted === true,
      orgHomesErased: job.steps.vault.orgHomesErased ?? 0,
      keysRevoked: job.steps.keys.keysRevoked ?? 0,
      runnersRevoked: job.steps.runners.runnersRevoked ?? 0,
      computers,
      onlineComputersNotified,
      offlineComputersNotifiedOnReconnect,
      upstreamRevocationWarnings: job.steps.oauth.upstreamRevocationWarnings ?? [],
      steps: job.steps,
      wormWritten: job.wormWritten,
      registryCoverage: {
        registryVersion: COMPANY_DATA_REGISTRY_VERSION,
        executedStoreIds: computeExecutedRegistryStoreIds(job),
        keptWithDisclosureIds: orgCoverage.keptWithDisclosureIds,
        immutableTombstoneReplayIds: orgCoverage.immutableTombstoneReplayIds,
      },
    } satisfies DeleteAccountResult;
  });

const patchStep = (
  job: AccountDeletionJob,
  id: AccountDeletionStepId,
  patch: AccountDeletionStepState
): Effect.Effect<AccountDeletionJob, AccountDeletionError> =>
  Effect.gen(function* () {
    const stepEvent = stepEventForPatch(patch.status);
    if (!stepEvent) {
      return yield* Effect.fail(
        new AccountDeletionError({
          reason: `account-deletion step ${id} cannot patch to pending`,
        })
      );
    }
    yield* transitionAccountDeletionStep(job.steps[id].status, stepEvent).pipe(
      Effect.mapError(mapStepIllegal)
    );
    const jobNext = yield* transitionAccountDeletionJob(job.status, { _tag: "Start" }).pipe(
      Effect.mapError(mapJobIllegal)
    );
    const updatedAt = yield* nowIsoEffect();
    return {
      ...job,
      status: jobNext.status,
      updatedAt,
      steps: { ...job.steps, [id]: patch },
    };
  });

export class AccountDeletionService extends Context.Service<
  AccountDeletionService,
  {
    /** Account erasure: identity + sole-owner orgs only. */
    readonly deleteAccount: (
      input: DeleteAccountInput
    ) => Effect.Effect<
      DeleteAccountResult,
      | AccountDeletionError
      | AccountDeletionIncompleteError
      | PaymentError
      | AccountDeletionJobStoreError
    >;
    /** Org erasure: `orgId` only; caller must be billing admin. */
    readonly deleteOrg: (
      input: DeleteAccountInput & { readonly orgId: string }
    ) => Effect.Effect<
      DeleteAccountResult,
      | AccountDeletionError
      | AccountDeletionIncompleteError
      | PaymentError
      | AccountDeletionJobStoreError
    >;
    readonly resumeDeletion: (
      jobId: string
    ) => Effect.Effect<
      DeleteAccountResult,
      | AccountDeletionError
      | AccountDeletionIncompleteError
      | PaymentError
      | AccountDeletionJobStoreError
    >;
  }
>()("clawql/AccountDeletionService") {}

export function accountDeletionLiveLayer(): Layer.Layer<
  AccountDeletionService,
  never,
  | IdentityStoreService
  | OrgCreditsService
  | IssuedApiKeyStoreService
  | PaymentAuditService
  | StripeBillingService
  | SupabaseAuthService
  | AccountDeletionJobStoreService
> {
  return Layer.effect(
    AccountDeletionService,
    Effect.gen(function* () {
      const identities = yield* IdentityStoreService;
      const orgs = yield* OrgCreditsService;
      const apiKeys = yield* IssuedApiKeyStoreService;
      const audit = yield* PaymentAuditService;
      const stripe = yield* StripeBillingService;
      const supabase = yield* SupabaseAuthService;
      const jobs = yield* AccountDeletionJobStoreService;

      const persist = (job: AccountDeletionJob) => jobs.save(job);

      const failStep = (job: AccountDeletionJob, id: AccountDeletionStepId, reason: string) =>
        Effect.gen(function* () {
          yield* transitionAccountDeletionStep(job.steps[id].status, { _tag: "Fail" }).pipe(
            Effect.mapError(mapStepIllegal)
          );
          const jobNext = yield* transitionAccountDeletionJob(job.status, { _tag: "Fail" }).pipe(
            Effect.mapError(mapJobIllegal)
          );
          const updatedAt = yield* nowIsoEffect();
          const failed: AccountDeletionJob = {
            ...job,
            status: jobNext.status,
            updatedAt,
            steps: {
              ...job.steps,
              [id]: { ...job.steps[id], status: "failed", error: reason, completedAt: updatedAt },
            },
          };
          const saved = yield* persist(failed);
          return yield* Effect.fail(new AccountDeletionIncompleteError({ reason, job: saved }));
        });

      const revokeKeysForOrg = (
        orgId: string,
        predicate: (subjectId: string) => boolean,
        store: Pick<typeof apiKeys, "listActive" | "revoke"> = apiKeys
      ): Effect.Effect<number, AccountDeletionError> =>
        Effect.gen(function* () {
          const active = yield* store
            .listActive({ orgId })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({ reason: `failed to list keys for ${orgId}`, cause })
              )
            );
          let keysRevoked = 0;
          for (const key of active.filter((k) => predicate(k.subjectId))) {
            const revoked = yield* store.revoke(key.id).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({
                    reason: `failed to revoke key ${key.id}`,
                    cause,
                  })
              )
            );
            if (revoked) keysRevoked += 1;
          }
          return keysRevoked;
        });

      const runRunners = (job: AccountDeletionJob, env?: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.runners)) return job;
          if (job.orgIds.length === 0) {
            const completedAt = yield* nowIsoEffect();
            return yield* persist(
              yield* patchStep(job, "runners", {
                status: "skipped",
                runnersRevoked: 0,
                scheduledComputers: [],
                completedAt,
              })
            );
          }
          const runnerEnv = env ?? process.env;
          const previouslySaved = job.steps.runners.scheduledComputers ?? [];

          // Phase 1 (#1961 follow-up): discover all paired computers across job.orgIds
          // and persist the merged list onto the deletion job STRICTLY BEFORE writing
          // pending wipes or revoking runners. If the server crashes after revoking
          // computers and before marking the step complete, retry reads this persisted
          // list instead of finding 0 non-revoked runners.
          const discoveredByOrg = new Map<string, readonly ScheduledComputerWipe[]>();
          const mergedDiscovered: ScheduledComputerWipe[] = [];
          for (const orgId of job.orgIds) {
            const existingForOrg = previouslySaved.filter(
              (c) => !c.orgId || c.orgId === orgId || job.orgIds.length === 1
            );
            const discovered = yield* Effect.result(
              discoverOrgRunnersForDeletionEffect({
                orgId,
                existing: existingForOrg,
                env: runnerEnv,
              })
            );
            if (discovered._tag === "Failure") {
              const reason =
                discovered.failure instanceof Error
                  ? discovered.failure.message
                  : String(discovered.failure);
              return yield* failStep(job, "runners", reason);
            }
            discoveredByOrg.set(orgId, discovered.success);
            mergedDiscovered.push(...discovered.success);
          }

          let currentJob = job;
          if (mergedDiscovered.length > 0 || previouslySaved.length > 0) {
            const updatedAt = yield* nowIsoEffect();
            currentJob = yield* persist({
              ...job,
              updatedAt,
              steps: {
                ...job.steps,
                runners: {
                  ...job.steps.runners,
                  scheduledComputers: mergedDiscovered,
                },
              },
            });
          }

          // Phase 2: schedule pending wipes and revoke runners using the persisted list.
          let runnersRevoked = 0;
          const scheduledComputers: ScheduledComputerWipe[] = [];
          for (const orgId of currentJob.orgIds) {
            const res = yield* Effect.result(
              scheduleAndRevokeOrgRunnersEffect({
                orgId,
                prediscoveredComputers: discoveredByOrg.get(orgId) ?? [],
                env: runnerEnv,
              })
            );
            if (res._tag === "Failure") {
              const reason =
                res.failure instanceof Error ? res.failure.message : String(res.failure);
              return yield* failStep(currentJob, "runners", reason);
            }
            runnersRevoked += res.success.revokedCount;
            scheduledComputers.push(...res.success.scheduledComputers);
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(currentJob, "runners", {
              status: "completed",
              runnersRevoked,
              scheduledComputers,
              completedAt,
            })
          );
        });

      const runOAuth = (
        job: AccountDeletionJob,
        env?: NodeJS.ProcessEnv,
        fetchImpl?: typeof fetch
      ) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.oauth)) return job;
          if (job.orgIds.length === 0) {
            const completedAt = yield* nowIsoEffect();
            return yield* persist(
              yield* patchStep(job, "oauth", {
                status: "skipped",
                oauthTokensRevoked: 0,
                upstreamRevocationWarnings: [],
                completedAt,
              })
            );
          }
          const stepEnv = env ?? process.env;
          let oauthTokensRevoked = 0;
          const warnings: UpstreamOAuthRevocationWarning[] = [];
          for (const orgId of job.orgIds) {
            const res = yield* revokeOrgUpstreamOAuthTokensBestEffortEffect({
              orgId,
              env: stepEnv,
              fetchImpl,
            });
            oauthTokensRevoked += res.revokedCount;
            warnings.push(...res.warnings);
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(job, "oauth", {
              status: "completed",
              oauthTokensRevoked,
              upstreamRevocationWarnings: warnings,
              completedAt,
            })
          );
        });

      const runKeys = (job: AccountDeletionJob, env: NodeJS.ProcessEnv = process.env) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.keys)) return job;
          let keysRevoked = 0;
          // Destroyed orgs: revoke every member's keys (not only the requester).
          for (const orgId of job.orgIds) {
            keysRevoked += yield* revokeKeysForOrg(orgId, () => true);
            yield* apiKeys.purgeByOrgId(orgId).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({
                    reason: `failed to purge key records for ${orgId}`,
                    cause,
                  })
              )
            );
          }
          // Left orgs (account scope): revoke only this user's keys. The console records
          // the sign-in subject on a key, not the ClawQL user id.
          const ownIds = tenantAliases(job.clawqlUserId, job.supabaseSubjects);
          for (const orgId of job.leaveOrgIds ?? []) {
            const isOwn = (subjectId: string) => ownIds.includes(subjectId);
            keysRevoked += yield* revokeKeysForOrg(orgId, isOwn);
            // The hosted console keeps each company's keys in that company's own folder.
            const companyHome = yield* resolveContainedOrgHomeEffect({
              home: resolveClawqlHome(env),
              orgId,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({ reason: `failed to list keys for ${orgId}`, cause })
              )
            );
            const companyKeys = createIssuedApiKeyStore({
              path: join(companyHome, "Auth", "api-keys.json"),
            });
            keysRevoked += yield* revokeKeysForOrg(orgId, isOwn, companyKeys);
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(job, "keys", {
              status: "completed",
              keysRevoked,
              completedAt,
            })
          );
        });

      const runOrg = (job: AccountDeletionJob) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.org)) return job;
          let orgsDeleted = 0;
          for (const orgId of job.orgIds) {
            const org = yield* orgs
              .get(orgId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AccountDeletionError({ reason: `failed to load org ${orgId}`, cause })
                )
              );
            if (!org) {
              orgsDeleted += 1;
              continue;
            }
            yield* orgs
              .deleteOrg(org.orgId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AccountDeletionError({ reason: `failed to delete org ${orgId}`, cause })
                )
              );
            // Unlink every identity that listed this org (not only the requester).
            yield* identities.removeOrgIdFromAll({ orgId }).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({
                    reason: `failed to detach org ${orgId} from identities`,
                    cause,
                  })
              )
            );
            orgsDeleted += 1;
          }
          const ownIds = tenantAliases(job.clawqlUserId, job.supabaseSubjects);
          for (const orgId of job.leaveOrgIds ?? []) {
            const leaveFailed = (cause: unknown) =>
              new AccountDeletionError({ reason: `failed to leave org ${orgId}`, cause });
            const org = yield* orgs.get(orgId).pipe(Effect.mapError(leaveFailed));
            for (const member of org?.members ?? []) {
              if (!ownIds.includes(member.memberTenantId) || member.status === "left") continue;
              yield* orgs
                .removeMember({
                  orgId,
                  memberTenantId: member.memberTenantId,
                  actorTenantId: member.memberTenantId,
                })
                .pipe(Effect.mapError(leaveFailed));
            }
            yield* identities.removeOrgId({ userId: job.clawqlUserId, orgId }).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({
                    reason: `failed to detach left org ${orgId} from identity`,
                    cause,
                  })
              )
            );
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(job, "org", {
              status: "completed",
              orgsDeleted,
              completedAt,
            })
          );
        });

      const runStripe = (job: AccountDeletionJob) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.stripe)) return job;
          if (job.stripeCustomerIds.length === 0) {
            const completedAt = yield* nowIsoEffect();
            return yield* persist(
              yield* patchStep(job, "stripe", {
                status: "skipped",
                stripeCustomersDeleted: 0,
                completedAt,
              })
            );
          }
          let stripeCustomersDeleted = 0;
          for (const customerId of job.stripeCustomerIds) {
            const deleted = yield* stripe.deleteCustomer(customerId).pipe(Effect.result);
            if (deleted._tag === "Success") {
              stripeCustomersDeleted += 1;
              continue;
            }
            if (deleted.failure instanceof StripeNotConfigured) {
              const completedAt = yield* nowIsoEffect();
              return yield* persist(
                yield* patchStep(job, "stripe", {
                  status: "skipped",
                  stripeCustomersDeleted,
                  completedAt,
                })
              );
            }
            return yield* failStep(
              job,
              "stripe",
              deleted.failure && typeof deleted.failure === "object" && "reason" in deleted.failure
                ? String((deleted.failure as { reason: string }).reason)
                : "stripe customer delete failed"
            );
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(job, "stripe", {
              status: "completed",
              stripeCustomersDeleted,
              completedAt,
            })
          );
        });

      const runVault = (job: AccountDeletionJob, env?: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.vault)) return job;
          if (job.orgIds.length === 0) {
            const completedAt = yield* nowIsoEffect();
            return yield* persist(
              yield* patchStep(job, "vault", {
                status: "skipped",
                orgHomesErased: 0,
                completedAt,
              })
            );
          }
          const vaultEnv = env ?? process.env;
          const home = resolveClawqlHome(vaultEnv);
          let orgHomesErased = 0;
          for (const orgId of job.orgIds) {
            const erased = yield* Effect.result(
              Effect.gen(function* () {
                // T32 step 4: record the durable org erasure tombstone BEFORE wiping
                // any org disk tree or Postgres state; fail closed if recording fails.
                yield* recordErasedOrgTombstoneEffect({
                  orgId,
                  deletionRef: job.jobId,
                  reason: "account_deletion",
                  env: vaultEnv,
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new AccountDeletionError({
                        reason: `failed to record erasure tombstone for org ${orgId}: ${cause.reason}`,
                        cause,
                      })
                  )
                );

                const orgRoot = yield* resolveOrgDataRootEffect({ orgId, env: vaultEnv });
                // Fail closed: wipe the whole org home (notes, memory.db, managed stores),
                // preserving an existing encrypted local audit-chain.jsonl in file mode.
                yield* wipeOrgRootPreservingAuditChainIfPresentEffect(orgRoot, vaultEnv);

                const agentsRoot = yield* resolveContainedOrgSubpathEffect({
                  home,
                  orgId,
                  segmentsBeforeOrgs: ["agents", "registry"],
                }).pipe(Effect.mapError(mapOrgIdPathError));
                yield* wipePathEffect(agentsRoot);

                const networkRoot = yield* resolveContainedOrgSubpathEffect({
                  home,
                  orgId,
                  segmentsBeforeOrgs: ["network", "registry"],
                }).pipe(Effect.mapError(mapOrgIdPathError));
                yield* wipePathEffect(networkRoot);
                yield* destroyOrgVaultConnectionSecretsEffect(orgId, vaultEnv);
                yield* Effect.tryPromise({
                  try: () =>
                    scrubDiskSystemStateForErasedOrg(home, orgId, {
                      scrubSharedJson: !stateDatabaseUrl(vaultEnv),
                    }),
                  catch: (cause) =>
                    new AccountDeletionError({
                      reason: `failed to scrub disk system state for org ${orgId}`,
                      cause,
                    }),
                });
                yield* deletePendingExecutionsForOrgEffect({ orgId, env: vaultEnv }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new AccountDeletionError({
                        reason: `failed to delete pending_executions for org ${orgId}: ${cause.reason}`,
                        cause,
                      })
                  )
                );
                yield* deleteSyncBucketOrgPrefixEffect({ orgId, env: vaultEnv }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new AccountDeletionError({
                        reason: `failed to wipe CLAWQL_SYNC_BUCKET prefix for org ${orgId}: ${cause.reason}`,
                        cause,
                      })
                  )
                );
                // Best-effort NATS CLAWQL_EVENTS stream purge for the erased org (T35 step 9).
                yield* purgeNatsOrgEventsBestEffortEffect({ orgId, env: vaultEnv });
                // Clear Postgres org state rows (`clawql_state`, `clawql_document_jobs`,
                // `clawql_document_staging`) plus org-owned system rows such as
                // `Dashboard/agent-chat-terminal-cleanup-index/*`, `runner-channel-watch/*`,
                // `idp-archive/<orgId>/*`, and root `Payments/*` org entries.
                if (stateDatabaseUrl(vaultEnv)) {
                  yield* Effect.tryPromise({
                    try: async () => {
                      await deletePostgresOrgStateRows({ orgId, env: vaultEnv });
                      if (stateSystemDatabaseUrl(vaultEnv)) {
                        await scrubPostgresSystemStateForErasedOrg(orgId, vaultEnv);
                      }
                    },
                    catch: (cause) =>
                      new AccountDeletionError({
                        reason: `failed to delete Postgres state rows for org ${orgId}`,
                        cause,
                      }),
                  });
                }
              })
            );
            if (erased._tag === "Failure") {
              const reason =
                erased.failure && typeof erased.failure === "object" && "reason" in erased.failure
                  ? String((erased.failure as { reason: string }).reason)
                  : "failed to erase org data";
              return yield* failStep(job, "vault", reason);
            }

            orgHomesErased += 1;
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(job, "vault", {
              status: "completed",
              orgHomesErased,
              completedAt,
            })
          );
        });

      const runSupabase = (job: AccountDeletionJob, env?: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          if (stepDone(job.steps.supabase)) return job;
          // Org-scoped delete must not erase the caller's auth identity.
          if (jobScope(job) === "org" || job.supabaseSubjects.length === 0) {
            const completedAt = yield* nowIsoEffect();
            return yield* persist(
              yield* patchStep(job, "supabase", {
                status: "skipped",
                supabaseUserDeleted: false,
                completedAt,
              })
            );
          }
          let supabaseUserDeleted = false;
          for (const subject of job.supabaseSubjects) {
            const del = yield* supabase.deleteAuthUser(subject, env).pipe(Effect.result);
            if (del._tag === "Success") {
              supabaseUserDeleted = true;
              continue;
            }
            const reason =
              del.failure && typeof del.failure === "object" && "reason" in del.failure
                ? String((del.failure as { reason: string }).reason)
                : "supabase auth user delete failed";
            return yield* failStep(job, "supabase", reason);
          }
          const completedAt = yield* nowIsoEffect();
          return yield* persist(
            yield* patchStep(job, "supabase", {
              status: "completed",
              supabaseUserDeleted,
              completedAt,
            })
          );
        });

      const finalize = (job: AccountDeletionJob, env?: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          const finalizeEnv = env ?? process.env;
          const systemsDone = yield* accountDeletionSystemsCompleteEffect(job);
          if (!systemsDone) {
            return yield* Effect.fail(
              new AccountDeletionIncompleteError({
                reason: "deletion systems incomplete",
                job,
              })
            );
          }

          let next = job;
          if (jobScope(next) === "account" && !next.identityDeleted) {
            yield* identities
              .deleteUser(next.clawqlUserId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AccountDeletionError({ reason: "failed to delete identity", cause })
                )
              );
            const updatedAt = yield* nowIsoEffect();
            next = yield* persist({ ...next, identityDeleted: true, updatedAt });
          } else if (jobScope(next) === "org" && !next.identityDeleted) {
            const updatedAt = yield* nowIsoEffect();
            next = yield* persist({ ...next, identityDeleted: true, updatedAt });
          }

          // T35-5 Deletion Order (crash-safe & idempotent):
          // 1. All company data above has already been deleted.
          // 2. Write the final zero-PII `org.delete_complete` audit entry (idempotent by recordId).
          // 3. Write & confirm the durable company deletion record (clawql_erasure_tombstones +
          //    out-of-band tombstones store) STRICTLY BEFORE destroying the Vault audit key so a
          //    crash between key destruction and job completion NEVER allows a late server/gateway
          //    write to recreate the key.
          // 4. Destroy the company's Vault audit key and confirm metadata is gone (HTTP 404).
          // Deletion reports success ONLY after Vault confirms every org key metadata is gone.
          for (const orgId of next.orgIds) {
            const recordId = `aud_org_delete_complete_${next.jobId}_${orgId}`;
            if (stateDatabaseUrl(finalizeEnv)) {
              yield* appendOrgDeleteCompleteAuditPostgresEffect({
                orgId,
                recordId,
                env: finalizeEnv,
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new AccountDeletionError({
                      reason: `failed to append org.delete_complete audit entry for org ${orgId}: ${cause.reason}`,
                      cause,
                    })
                )
              );
            } else {
              const orgRoot = yield* resolveOrgDataRootEffect({ orgId, env: finalizeEnv });
              yield* appendOrgDeleteCompleteFileAuditEffect({
                orgId,
                recordId,
                auditChainPath: join(orgRoot, "Dashboard", "audit-chain.jsonl"),
                env: finalizeEnv,
              });
            }
            yield* recordErasedOrgTombstoneEffect({
              orgId,
              deletionRef: next.jobId,
              reason: "account_deletion",
              env: finalizeEnv,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({
                    reason: `failed to confirm durable deletion record before key destruction for org ${orgId}: ${cause.reason}`,
                    cause,
                  })
              )
            );
            yield* destroyOrgAuditKeyEffect(orgId, finalizeEnv).pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({
                    reason: `failed to destroy Vault audit key for org ${orgId}: ${cause.reason}`,
                    cause,
                  })
              )
            );
          }

          // Capture computer labels for the completion response BEFORE stripping
          // them from the persisted completed job in `Auth/account-deletion-jobs.json`.
          const scheduledWithLabels = next.steps.runners.scheduledComputers ?? [];

          if (!next.wormWritten) {
            yield* audit.appendEntry(
              buildAccountDeletedEntry({
                deletionJobId: next.jobId,
                orgCount: next.orgIds.length,
                stripeCustomerCount: next.stripeCustomerIds.length,
                supabaseSubjectCount: next.supabaseSubjects.length,
                correlationId: next.correlationId,
              })
            );
            const completed = yield* transitionAccountDeletionJob(next.status, {
              _tag: "Complete",
            }).pipe(Effect.mapError(mapJobIllegal));
            const updatedAt = yield* nowIsoEffect();
            // T35 Decision 7: once a deletion job is completed, scrub PII fields
            // (stripeCustomerIds, supabaseSubjects, computer labels) and retain only opaque job metadata.
            next = yield* persist(
              stripCompletedJobScheduledComputerLabels({
                ...next,
                stripeCustomerIds: [],
                supabaseSubjects: [],
                wormWritten: true,
                status: completed.status,
                updatedAt,
              })
            );
          } else if (next.status !== "completed") {
            const completed = yield* transitionAccountDeletionJob(next.status, {
              _tag: "Complete",
            }).pipe(Effect.mapError(mapJobIllegal));
            const updatedAt = yield* nowIsoEffect();
            next = yield* persist(
              stripCompletedJobScheduledComputerLabels({
                ...next,
                stripeCustomerIds: [],
                supabaseSubjects: [],
                status: completed.status,
                updatedAt,
              })
            );
          }

          return yield* resultFromJobEffect(next, env, scheduledWithLabels);
        });

      const runJob = (job: AccountDeletionJob, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch) =>
        Effect.gen(function* () {
          if (job.status === "completed" && job.wormWritten) {
            return yield* resultFromJobEffect(job, env);
          }
          let current = job;
          if (job.status !== "completed") {
            const startEvent =
              job.status === "failed"
                ? ({ _tag: "Resume" } as const)
                : ({ _tag: "Start" } as const);
            const started = yield* transitionAccountDeletionJob(job.status, startEvent).pipe(
              Effect.mapError(mapJobIllegal)
            );
            if (started.status !== job.status) {
              const updatedAt = yield* nowIsoEffect();
              current = yield* persist({ ...job, status: started.status, updatedAt });
            }
          }
          for (const step of ACCOUNT_DELETION_STEPS) {
            if (step === "runners") current = yield* runRunners(current, env);
            else if (step === "oauth") current = yield* runOAuth(current, env, fetchImpl);
            else if (step === "keys") current = yield* runKeys(current, env);
            else if (step === "org") current = yield* runOrg(current);
            else if (step === "stripe") current = yield* runStripe(current);
            else if (step === "vault") current = yield* runVault(current, env);
            else current = yield* runSupabase(current, env);
          }
          return yield* finalize(current, env);
        });

      const loadUser = (userId: string) =>
        Effect.gen(function* () {
          const user = yield* identities
            .getByUserId(userId)
            .pipe(
              Effect.mapError(
                (cause) => new AccountDeletionError({ reason: "failed to load ClawQL user", cause })
              )
            );
          if (!user) {
            return yield* Effect.fail(new AccountDeletionError({ reason: "unknown ClawQL user" }));
          }
          return user;
        });

      const snapshotOrgTargets = (userId: string, orgIdRaw: string) =>
        Effect.gen(function* () {
          const user = yield* loadUser(userId);
          const orgId = yield* sanitizeOrgIdEffect(orgIdRaw).pipe(
            Effect.map((id) => id.toLowerCase()),
            Effect.mapError(mapOrgIdPathError)
          );
          const org = yield* orgs
            .get(orgId)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AccountDeletionError({ reason: `failed to load org ${orgId}`, cause })
              )
            );
          if (!org) {
            return yield* Effect.fail(new AccountDeletionError({ reason: `unknown org ${orgId}` }));
          }
          const subjects = user.identities
            .filter((i) => i.provider === "supabase")
            .map((i) => i.subject);
          if (!isBillingAdmin(org, userId, subjects)) {
            return yield* Effect.fail(
              new AccountDeletionError({
                reason: "only a billing admin can delete this organization",
              })
            );
          }
          const stripeIds = org.stripeCustomerId?.trim() ? [org.stripeCustomerId.trim()] : [];
          return {
            user,
            scope: "org" as const,
            orgIds: [org.orgId],
            leaveOrgIds: [] as string[],
            stripeIds,
            supabaseSubjects: [] as string[],
          };
        });

      const snapshotAccountTargets = (userId: string) =>
        Effect.gen(function* () {
          const user = yield* loadUser(userId);
          const subjects = user.identities
            .filter((i) => i.provider === "supabase")
            .map((i) => i.subject);
          const candidateIds = new Set<string>([...user.orgIds]);
          const tenantOrgs = yield* orgs
            .findForTenant(userId)
            .pipe(
              Effect.mapError(
                (cause) => new AccountDeletionError({ reason: "failed to list orgs", cause })
              )
            );
          for (const org of tenantOrgs) candidateIds.add(org.orgId);
          for (const subject of subjects) {
            const linked = yield* orgs
              .findForTenant(subject)
              .pipe(
                Effect.mapError(
                  (cause) => new AccountDeletionError({ reason: "failed to list orgs", cause })
                )
              );
            for (const org of linked) candidateIds.add(org.orgId);
          }
          const orgIds: string[] = [];
          const leaveOrgIds: string[] = [];
          const stripeIds = new Set<string>();
          for (const orgId of candidateIds) {
            const org = yield* orgs
              .get(orgId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AccountDeletionError({ reason: `failed to load org ${orgId}`, cause })
                )
              );
            if (!org) continue;
            const aliases = tenantAliases(userId, subjects);
            const hasMembershipEntry = org.members.some((m) => aliases.includes(m.memberTenantId));
            const listedAsBillingAdmin = aliases.some((id) =>
              org.billingAdminTenantIds.includes(id)
            );
            const isMember =
              org.members.some(
                (m) =>
                  aliases.includes(m.memberTenantId) &&
                  (m.status === "active" || m.status === "suspended")
              ) || user.orgIds.includes(org.orgId);
            if (!isMember && !isBillingAdmin(org, userId, subjects)) continue;

            // Safe direction: billingAdminTenantIds without a members[] row is inconsistent —
            // refuse rather than leave a dangling admin listing after identity wipe.
            if (listedAsBillingAdmin && !hasMembershipEntry) {
              return yield* Effect.fail(
                new AccountDeletionError({
                  code: "sole_billing_admin",
                  orgIds: [org.orgId],
                  reason: `cannot delete account while listed as billing admin of org ${org.orgId} without a membership record; transfer billing admin or delete the organization first`,
                })
              );
            }

            if (mayAutoDestroyOrg(org, userId, subjects)) {
              orgIds.push(org.orgId);
              if (org.stripeCustomerId?.trim()) stripeIds.add(org.stripeCustomerId.trim());
              continue;
            }

            if (
              isSoleBillingAdmin(org, userId, subjects) &&
              !isSoleActiveMember(org, userId, subjects)
            ) {
              return yield* Effect.fail(
                new AccountDeletionError({
                  code: "sole_billing_admin",
                  orgIds: [org.orgId],
                  reason: `cannot delete account while sole billing admin of org ${org.orgId} with other active members; promote another billing admin first (transfer billing admin) or delete the organization first`,
                })
              );
            }

            if (isMember) {
              leaveOrgIds.push(org.orgId);
            }
          }
          const supabaseSubjects = user.identities
            .filter((i) => i.provider === "supabase")
            .map((i) => i.subject);
          return {
            user,
            scope: "account" as const,
            orgIds,
            leaveOrgIds,
            stripeIds: [...stripeIds],
            supabaseSubjects,
          };
        });

      const createJob = (
        input: DeleteAccountInput & { clawqlUserId: string; scope: AccountDeletionScope }
      ) =>
        Effect.gen(function* () {
          if (input.scope === "org" && !input.orgId?.trim()) {
            return yield* Effect.fail(
              new AccountDeletionError({ reason: "orgId is required for org deletion" })
            );
          }
          const snap =
            input.scope === "org"
              ? yield* snapshotOrgTargets(input.clawqlUserId, input.orgId!)
              : yield* snapshotAccountTargets(input.clawqlUserId);
          if (
            input.scope === "account" &&
            input.requireSoleOrgConfirmation === true &&
            snap.orgIds.length > 0
          ) {
            return yield* Effect.fail(
              new AccountDeletionError({
                code: "sole_member_company_confirmation_required",
                orgIds: snap.orgIds,
                reason: `You are the only member of organization(s) ${snap.orgIds.join(", ")}. Confirm deleting the company together with your account (confirmSoleOrgDeletion: true), or delete the organization first so no orphaned company is left behind.`,
              })
            );
          }
          const jobId = yield* generateAccountDeletionJobIdEffect();
          const now = yield* nowIsoEffect();
          const steps = yield* emptyAccountDeletionStepsEffect();
          const job: AccountDeletionJob = {
            jobId,
            clawqlUserId: input.clawqlUserId.trim(),
            status: "pending",
            scope: snap.scope,
            orgIds: snap.orgIds,
            leaveOrgIds: snap.leaveOrgIds,
            stripeCustomerIds: snap.stripeIds,
            supabaseSubjects: snap.supabaseSubjects,
            steps,
            identityDeleted: false,
            wormWritten: false,
            createdAt: now,
            updatedAt: now,
            correlationId: input.correlationId,
          };
          return yield* jobs.create(job);
        });

      const startOrResume = (input: DeleteAccountInput & { scope: AccountDeletionScope }) =>
        Effect.gen(function* () {
          const jobId = input.jobId?.trim();
          if (jobId) {
            const valid = yield* isAccountDeletionJobIdEffect(jobId);
            if (!valid) {
              return yield* Effect.fail(
                new AccountDeletionError({ reason: "invalid deletion job id" })
              );
            }
            const existing = yield* jobs.get(jobId);
            if (!existing) {
              return yield* Effect.fail(
                new AccountDeletionError({ reason: "unknown deletion job" })
              );
            }
            return yield* runJob(existing, input.env, input.fetchImpl);
          }

          const userId = input.clawqlUserId?.trim();
          if (!userId) {
            return yield* Effect.fail(
              new AccountDeletionError({ reason: "clawqlUserId is required" })
            );
          }
          const open = yield* jobs.findOpenByUserId(userId, {
            scope: input.scope,
            orgId: input.scope === "org" ? input.orgId : undefined,
          });
          const job =
            open ??
            (yield* createJob({
              ...input,
              clawqlUserId: userId,
              scope: input.scope,
            }));
          return yield* runJob(job, input.env, input.fetchImpl);
        });

      const deleteAccount = (input: DeleteAccountInput) => {
        const inferred: AccountDeletionScope =
          input.scope ?? (input.orgId?.trim() ? "org" : "account");
        return startOrResume({ ...input, scope: inferred });
      };

      const deleteOrg = (input: DeleteAccountInput & { readonly orgId: string }) =>
        startOrResume({ ...input, scope: "org", orgId: input.orgId });

      const resumeDeletion = (jobId: string) => deleteAccount({ jobId });

      return AccountDeletionService.of({ deleteAccount, deleteOrg, resumeDeletion });
    })
  );
}
