/**
 * Managed console org / account erasure — wires Settings → POST /org/delete
 * to clawql-payments AccountDeletionService (keys → org → Stripe → vault → Supabase).
 * Server verifies WebAuthn; client pinVerified is ignored.
 */
import {
  COMPANY_DATA_REGISTRY_VERSION,
  assertRegisteredCompanyDataStoreIds,
  deletePendingExecutionsForOrg,
  deletePostgresOrgStateRows,
  getKeptOnOrgDeleteDisclosureItems,
  recordErasedOrgTombstoneEffect,
  resolveStateHome,
  scrubDiskSystemStateForErasedOrg,
  scrubPostgresSystemStateForErasedOrg,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  type KeptOnOrgDeleteDisclosureItem,
} from "clawql-core";
import {
  AccountDeletionIncompleteError,
  AccountDeletionService,
  resolveOrgDataRootEffect,
  checkoutIdentityLayer,
  resolveExistingSessionIdentityEffect,
  type DeleteAccountResult,
} from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { rm } from "node:fs/promises";

import { Effect } from "effect";

import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";

import {
  accessTokenAuthTimeSec,
  issueApproveChallengeEffect,
  recentAuthSatisfied,
  verifyApproveAssertionEffect,
} from "@/lib/managed/approve-webauthn";
import {
  revokeAllOrgUpstreamOAuthTokensBestEffortEffect,
  type UpstreamOAuthRevocationWarning,
} from "@/lib/managed/live/connection-oauth";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  scheduleOrgPurgeForRunnersEffect,
  type OrgComputerNotification,
} from "@/lib/managed/live/runner-channel";
import { revokeAllRunnersForOrgEffect } from "@/lib/managed/live/runners";
import type { ManagedSession } from "@/lib/managed/session";

/** Match KEY-09 / payments account-delete default (5 minutes). */
export const ORG_DELETE_FRESH_SIGN_IN_SECONDS = 300;

export const ORG_DELETE_REVIEW_ID = "__org_delete__";
export const ORG_DELETE_KIND = "org_delete";
export const ORG_DELETE_DECISION = "org_delete";
export const ORG_DELETE_CHANGE_HASH = "org_delete";

export type OrgDeleteChallengeResult = {
  readonly options: Record<string, unknown>;
  readonly challenge: string;
};

export type OrgRunnerRevokeResult =
  | { readonly status: "ok"; readonly revoked: number }
  | { readonly status: "failed"; readonly detail: string };

export type OrgDeleteRegistryCoverage = {
  readonly registryVersion: string;
  readonly executedStoreIds: readonly string[];
  readonly keptDisclosureItems: readonly KeptOnOrgDeleteDisclosureItem[];
};

/**
 * Generates the pre-deletion "what stays and why" customer disclosure list
 * directly from the canonical per-company data store registry (T35 step 6).
 */
export const getOrgDeleteDisclosureItems = (): readonly KeptOnOrgDeleteDisclosureItem[] =>
  getKeptOnOrgDeleteDisclosureItems();

export type OrgDeleteCompleteResult = {
  readonly ok: true;
  readonly jobId: string;
  readonly status: DeleteAccountResult["status"];
  readonly deletionRef: string;
  /** Present only when the erasure job finished successfully (WORM written). */
  readonly deletionCertificate?: string;
  readonly steps: DeleteAccountResult["steps"];
  readonly resumable?: boolean;
  readonly message: string;
  readonly runnerRevoke: OrgRunnerRevokeResult;
  /** Online paired computers immediately queued for `org.purge_local` (T35 step 4). */
  readonly onlineComputersNotified: readonly OrgComputerNotification[];
  /** Offline paired computers that will receive `org.purge_local` on next reconnect (T35 step 4). */
  readonly offlineComputersNotifiedOnReconnect: readonly OrgComputerNotification[];
  /** Non-fatal upstream OAuth provider revocation warnings (T35 Decision 11). */
  readonly upstreamRevocationWarnings: readonly UpstreamOAuthRevocationWarning[];
  /** Canonical company data store registry coverage recorded for this org deletion (T35-2). */
  readonly registryCoverage: OrgDeleteRegistryCoverage;
};

export class OrgDeleteError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "OrgDeleteError";
    this.status = status;
    this.code = code;
  }
}

export function extractOrgDeleteError(exit: {
  readonly _tag: "Failure";
  readonly cause: unknown;
}): {
  message: string;
  status: number;
  code: string;
} {
  const first = firstEffectFailureError(exit.cause);
  const err =
    first instanceof OrgDeleteError
      ? first
      : first &&
          typeof first === "object" &&
          (first as { name?: string }).name === "OrgDeleteError" &&
          typeof (first as { status?: unknown }).status === "number" &&
          typeof (first as { code?: unknown }).code === "string"
        ? (first as OrgDeleteError)
        : null;
  if (err) return { message: err.message, status: err.status, code: err.code };
  const fallback = effectExitFailureMessage(exit, "Delete failed");
  if (/sign in again/i.test(fallback)) {
    return { message: fallback, status: 401, code: "reauthentication_required" };
  }
  return { message: fallback || "Delete failed", status: 500, code: "delete_failed" };
}

const freshSignInOrFail = (
  session: ManagedSession,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, OrgDeleteError> =>
  Effect.gen(function* () {
    const authTime =
      accessTokenAuthTimeSec(session.accessToken) ??
      (session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined);
    const maxAgeRaw = env.CLAWQL_ACCOUNT_DELETE_MAX_AUTH_AGE_SECONDS?.trim();
    const maxAge =
      maxAgeRaw && Number.isFinite(Number(maxAgeRaw))
        ? Math.floor(Number(maxAgeRaw))
        : ORG_DELETE_FRESH_SIGN_IN_SECONDS;
    if (!recentAuthSatisfied(authTime, maxAge)) {
      yield* appendManagedAuditRuntimeEffect({
        orgId: session.orgId,
        actor: session.displayName || session.email,
        action: "org.delete",
        outcome: "Asked to sign in again before the key prompt",
        tone: "warn",
      });
      return yield* Effect.fail(
        new OrgDeleteError(
          "sign in again before deleting the org",
          401,
          "reauthentication_required"
        )
      );
    }
  });

export const issueOrgDeleteChallengeEffect = (input: {
  readonly session: ManagedSession;
  readonly rpId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OrgDeleteChallengeResult, OrgDeleteError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* freshSignInOrFail(input.session, env);
    const issued = yield* issueApproveChallengeEffect({
      userId: input.session.userId,
      reviewId: ORG_DELETE_REVIEW_ID,
      kind: ORG_DELETE_KIND,
      decision: ORG_DELETE_DECISION,
      changeHash: ORG_DELETE_CHANGE_HASH,
      rpId: input.rpId,
      orgId: input.session.orgId,
      env,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrgDeleteError(
            cause instanceof Error && /no_passkey/i.test(cause.message)
              ? "Register a passkey before deleting the organization"
              : "Could not issue delete challenge",
            403,
            "challenge_failed"
          )
      )
    );
    return issued;
  });

export const verifyOrgDeleteAssertionEffect = (input: {
  readonly session: ManagedSession;
  readonly response: unknown;
  readonly rpId: string;
  readonly origin: string | string[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly credentialId: string }, OrgDeleteError> =>
  verifyApproveAssertionEffect({
    userId: input.session.userId,
    reviewId: ORG_DELETE_REVIEW_ID,
    kind: ORG_DELETE_KIND,
    decision: ORG_DELETE_DECISION,
    changeHash: ORG_DELETE_CHANGE_HASH,
    response: input.response,
    rpId: input.rpId,
    origin: input.origin,
    orgId: input.session.orgId,
    env: input.env,
  }).pipe(
    Effect.mapError(
      () => new OrgDeleteError("Passkey assertion failed", 403, "webauthn_verify_failed")
    )
  );

export const runOrgAccountDeletionEffect = (input: {
  readonly session: ManagedSession;
  readonly accessToken: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly correlationId?: string;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<OrgDeleteCompleteResult, OrgDeleteError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* freshSignInOrFail(input.session, env);

    // T35 step 4: inspect all paired non-revoked computers BEFORE revoking them,
    // enqueue `org.purge_local` for online computers, and persist durable pending
    // wipe records for offline computers so they wipe local copies on next reconnect.
    const purgeScheduled = yield* scheduleOrgPurgeForRunnersEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(
      Effect.catch((cause) => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `[managed-org-delete] runner purge schedule failed for org ${input.session.orgId}: ${detail.slice(0, 160)}`
        );
        return Effect.succeed({
          onlineComputersNotified: [] as readonly OrgComputerNotification[],
          offlineComputersNotifiedOnReconnect: [] as readonly OrgComputerNotification[],
        });
      })
    );

    const runnerRevoke: OrgRunnerRevokeResult = yield* revokeAllRunnersForOrgEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(
      Effect.map((revoked) => ({ status: "ok" as const, revoked })),
      Effect.catch((cause): Effect.Effect<OrgRunnerRevokeResult> => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `[managed-org-delete] runner revoke failed for org ${input.session.orgId}: ${detail.slice(0, 160)}`
        );
        return Effect.succeed({
          status: "failed",
          detail: detail.slice(0, 160),
        });
      })
    );

    // T35 Decision 11: best-effort upstream OAuth revocation BEFORE wiping Vault / local secrets.
    const oauthRevocation = yield* revokeAllOrgUpstreamOAuthTokensBestEffortEffect({
      orgId: input.session.orgId,
      env,
      fetchImpl: input.fetchImpl,
    });

    const runnerAudit =
      runnerRevoke.status === "ok"
        ? `; runner revoke ok (${runnerRevoke.revoked})`
        : `; runner revoke failed: ${runnerRevoke.detail}`;

    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "org.delete",
      outcome: `Deletion requested${runnerAudit}`,
      tone: "warn",
    });

    const identity = yield* Effect.tryPromise({
      try: () =>
        Effect.runPromise(
          resolveExistingSessionIdentityEffect(input.accessToken, env).pipe(
            Effect.provide(checkoutIdentityLayer(env))
          )
        ),
      catch: (cause) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (/reauthentication required/i.test(message)) {
          return new OrgDeleteError(
            "sign in again before deleting the org",
            401,
            "reauthentication_required"
          );
        }
        if (/unknown ClawQL user|JWT|anonymous/i.test(message)) {
          return new OrgDeleteError(message, 401, "unauthorized");
        }
        return new OrgDeleteError(message, 500, "identity_failed");
      },
    });

    const result = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await runPaymentsEffect(
            Effect.gen(function* () {
              const svc = yield* AccountDeletionService;
              return yield* svc.deleteOrg({
                clawqlUserId: identity.user.userId,
                orgId: input.session.orgId,
                correlationId: input.correlationId,
                env,
              });
            }),
            env
          );
        } catch (err) {
          if (
            err instanceof AccountDeletionIncompleteError ||
            (err instanceof Error &&
              err.name === "AccountDeletionIncompleteError" &&
              "job" in err &&
              "reason" in err)
          ) {
            const incomplete = err as AccountDeletionIncompleteError;
            return {
              incomplete: true as const,
              job: incomplete.job,
              reason: incomplete.reason,
            };
          }
          throw err;
        }
      },
      catch: (cause) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        return new OrgDeleteError(message, 500, "deletion_failed");
      },
    });

    if ("incomplete" in result && result.incomplete) {
      const executedIncomplete = assertRegisteredCompanyDataStoreIds([
        ...(runnerRevoke.status === "ok" ? ["state.org.runners"] : []),
        ...(purgeScheduled.onlineComputersNotified.length +
          purgeScheduled.offlineComputersNotifiedOnReconnect.length >
        0
          ? ["runner.customer_computer_files", "state.sys.runner_pending_org_wipe"]
          : []),
      ]);
      return {
        ok: true as const,
        jobId: result.job.jobId,
        status: result.job.status,
        deletionRef: result.job.jobId,
        steps: result.job.steps,
        resumable: true,
        message:
          "Deletion requested — erasure is incomplete and resumable; no completion certificate until every step finishes",
        runnerRevoke,
        onlineComputersNotified: purgeScheduled.onlineComputersNotified,
        offlineComputersNotifiedOnReconnect: purgeScheduled.offlineComputersNotifiedOnReconnect,
        upstreamRevocationWarnings: oauthRevocation.warnings,
        registryCoverage: {
          registryVersion: COMPANY_DATA_REGISTRY_VERSION,
          executedStoreIds: executedIncomplete,
          keptDisclosureItems: getKeptOnOrgDeleteDisclosureItems(),
        },
      };
    }

    const completed = result as DeleteAccountResult;
    const finished = completed.status === "completed" && completed.wormWritten;
    if (finished) {
      yield* recordErasedOrgTombstoneEffect({
        orgId: input.session.orgId,
        deletionRef: completed.deletionRef,
        reason: "org_delete",
        env,
      }).pipe(
        Effect.mapError((cause) => new OrgDeleteError(cause.reason, 500, "deletion_failed"))
      );
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "org.delete",
        outcome: "Deletion complete",
        tone: "danger",
      });
      // Completion audit recreates the org home. Remove it again so the org tree stays gone.
      // Also clear any recreated Postgres org rows (`clawql_state`, `clawql_document_jobs`,
      // `clawql_document_staging`), `pending_executions`, and disk/Postgres system state.
      const orgRoot = yield* resolveOrgDataRootEffect({
        orgId: input.session.orgId,
        env,
      }).pipe(Effect.mapError((cause) => new OrgDeleteError(cause.reason, 500, "deletion_failed")));
      yield* Effect.tryPromise({
        try: async () => {
          await rm(orgRoot, { recursive: true, force: true });
          await scrubDiskSystemStateForErasedOrg(resolveStateHome(env), input.session.orgId, {
            scrubSharedJson: !stateDatabaseUrl(env),
          });
          await deletePendingExecutionsForOrg({ orgId: input.session.orgId, env });
          if (stateDatabaseUrl(env)) {
            await deletePostgresOrgStateRows({ orgId: input.session.orgId, env });
            if (stateSystemDatabaseUrl(env)) {
              await scrubPostgresSystemStateForErasedOrg(input.session.orgId, env);
            }
          }
        },
        catch: (cause) =>
          new OrgDeleteError(
            cause instanceof Error ? cause.message : "failed to erase org data",
            500,
            "deletion_failed"
          ),
      });
    }

    const executedStoreIds = assertRegisteredCompanyDataStoreIds([
      ...(completed.registryCoverage?.executedStoreIds ?? []),
      ...(runnerRevoke.status === "ok" ? ["state.org.runners"] : []),
      ...(purgeScheduled.onlineComputersNotified.length +
        purgeScheduled.offlineComputersNotifiedOnReconnect.length >
      0
        ? ["runner.customer_computer_files", "state.sys.runner_pending_org_wipe"]
        : []),
      ...(finished
        ? [
            "pg.clawql_erasure_tombstones",
            "obj.out_of_band_erasure_tombstones",
            "pg.clawql_state",
            "pg.clawql_document_jobs",
            "pg.clawql_document_staging",
            "pg.pending_executions",
            "state.sys.terminal_cleanup_index",
            "state.sys.runner_channel_watch",
            "state.sys.automation_index",
            "state.sys.idp_archive",
            "state.sys.payments_registries",
          ]
        : []),
    ]);

    return {
      ok: true as const,
      jobId: completed.jobId,
      status: completed.status,
      deletionRef: completed.deletionRef,
      deletionCertificate: finished ? completed.deletionRef : undefined,
      steps: completed.steps,
      message: finished
        ? "Deletion complete"
        : "Deletion requested — waiting for erasure job to finish before issuing a certificate",
      runnerRevoke,
      onlineComputersNotified: purgeScheduled.onlineComputersNotified,
      offlineComputersNotifiedOnReconnect: purgeScheduled.offlineComputersNotifiedOnReconnect,
      upstreamRevocationWarnings: oauthRevocation.warnings,
      registryCoverage: {
        registryVersion: COMPANY_DATA_REGISTRY_VERSION,
        executedStoreIds,
        keptDisclosureItems: getKeptOnOrgDeleteDisclosureItems(),
      },
    };
  });
