/**
 * File-backed resumable account-deletion jobs (per-step status).
 * Path: `$CLAWQL_HOME/Auth/account-deletion-jobs.json`.
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Context, Data, Effect, Layer, Semaphore } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import type {
  ScheduledComputerWipe,
  UpstreamOAuthRevocationWarning,
} from "./org-deletion-side-effects.js";

export const ACCOUNT_DELETION_STEPS = [
  "runners",
  "oauth",
  "keys",
  "org",
  "stripe",
  "vault",
  "supabase",
] as const;
export type AccountDeletionStepId = (typeof ACCOUNT_DELETION_STEPS)[number];

export type AccountDeletionStepStatus = "pending" | "completed" | "skipped" | "failed";

export type AccountDeletionStepState = {
  readonly status: AccountDeletionStepStatus;
  readonly error?: string;
  readonly completedAt?: string;
  readonly runnersRevoked?: number;
  readonly scheduledComputers?: readonly ScheduledComputerWipe[];
  readonly oauthTokensRevoked?: number;
  readonly upstreamRevocationWarnings?: readonly UpstreamOAuthRevocationWarning[];
  readonly keysRevoked?: number;
  readonly orgsDeleted?: number;
  readonly stripeCustomersDeleted?: number;
  /** Org home trees wiped under `$CLAWQL_HOME/orgs/<orgId>` (and sibling registries). */
  readonly orgHomesErased?: number;
  readonly supabaseUserDeleted?: boolean;
};

/** Pre-rename field kept only for migrate-on-read of in-flight job JSON. */
type LegacyVaultStepFields = {
  readonly vaultNotesErased?: number;
};

/**
 * Prefer `orgHomesErased`; once-migrate legacy `vaultNotesErased` from persisted job JSON.
 */
export function migrateAccountDeletionStepState(
  step: AccountDeletionStepState & LegacyVaultStepFields
): AccountDeletionStepState {
  const legacy = step.vaultNotesErased;
  if (step.orgHomesErased !== undefined || legacy === undefined) {
    if (legacy === undefined) return step;
    const { vaultNotesErased: _drop, ...rest } = step;
    return rest;
  }
  const { vaultNotesErased: _drop, ...rest } = step;
  return { ...rest, orgHomesErased: legacy };
}

export const migrateAccountDeletionStepStateEffect = (
  step: AccountDeletionStepState & LegacyVaultStepFields
): Effect.Effect<AccountDeletionStepState> =>
  Effect.sync(() => migrateAccountDeletionStepState(step));

export type AccountDeletionJobStatus = "pending" | "in_progress" | "failed" | "completed";

/** `org` = erase one org only; `account` = identity + sole-owner orgs. */
export type AccountDeletionScope = "org" | "account";

export type AccountDeletionJob = {
  readonly jobId: string;
  readonly clawqlUserId: string;
  readonly status: AccountDeletionJobStatus;
  /** Orgs whose records / Stripe / vault homes are destroyed. */
  readonly orgIds: readonly string[];
  /**
   * Orgs the user leaves without deleting (account scope only).
   * Membership + the user's keys are removed; other members' data stays.
   */
  readonly leaveOrgIds?: readonly string[];
  readonly stripeCustomerIds: readonly string[];
  readonly supabaseSubjects: readonly string[];
  /** Defaults to `account` for jobs created before scoped delete. */
  readonly scope?: AccountDeletionScope;
  readonly steps: Record<AccountDeletionStepId, AccountDeletionStepState>;
  readonly identityDeleted: boolean;
  readonly wormWritten: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly correlationId?: string;
};

export type AccountDeletionJobFile = {
  readonly version: 1;
  readonly jobs: readonly AccountDeletionJob[];
};

export class AccountDeletionJobStoreError extends Data.TaggedError("AccountDeletionJobStoreError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export type AccountDeletionJobStoreOptions = {
  readonly path: string;
  /** Environment that selects file or Postgres state. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
};

const emptyStep = (): AccountDeletionStepState => ({ status: "pending" });

export const emptyAccountDeletionStepsEffect = (): Effect.Effect<
  Record<AccountDeletionStepId, AccountDeletionStepState>
> =>
  Effect.sync(() => ({
    runners: emptyStep(),
    oauth: emptyStep(),
    keys: emptyStep(),
    org: emptyStep(),
    stripe: emptyStep(),
    vault: emptyStep(),
    supabase: emptyStep(),
  }));

export const generateAccountDeletionJobIdEffect = (): Effect.Effect<string> =>
  Effect.sync(() => `adj_${randomBytes(16).toString("hex")}`);

export const defaultAccountDeletionJobsPathEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string> =>
  Effect.sync(() => {
    const override = env.CLAWQL_ACCOUNT_DELETION_JOBS_PATH?.trim();
    if (override) return override;
    const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
    return join(home, "Auth", "account-deletion-jobs.json");
  });

export const isAccountDeletionJobIdEffect = (jobId: string): Effect.Effect<boolean> =>
  Effect.sync(() => /^adj_[a-f0-9]{32}$/.test(jobId.trim()));

export const accountDeletionSystemsCompleteEffect = (
  job: AccountDeletionJob
): Effect.Effect<boolean> =>
  Effect.sync(() =>
    ACCOUNT_DELETION_STEPS.every((id) => {
      const status = job.steps[id].status;
      return status === "completed" || status === "skipped";
    })
  );

function emptyStore(): AccountDeletionJobFile {
  return { version: 1, jobs: [] };
}

function errMsg(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function stripScheduledComputerLabels(
  list: readonly ScheduledComputerWipe[] | undefined
): readonly ScheduledComputerWipe[] | undefined {
  if (!list) return list;
  let changed = false;
  const cleaned = list.map((item) => {
    if (!("label" in item)) return item;
    changed = true;
    const { label: _dropLabel, ...rest } = item;
    return rest;
  });
  return changed ? cleaned : list;
}

/**
 * Keep computer labels ONLY while a deletion job is unfinished; once a job is
 * `completed`, strip `label` from `scheduledComputers` so personal computer
 * names never persist long-term in `Auth/account-deletion-jobs.json`.
 */
export function stripCompletedJobScheduledComputerLabels(
  job: AccountDeletionJob
): AccountDeletionJob {
  if (job.status !== "completed") return job;
  const runnersStep = job.steps.runners;
  const cleanedStepList = stripScheduledComputerLabels(runnersStep?.scheduledComputers);
  let nextJob = job;
  if (runnersStep && cleanedStepList !== runnersStep.scheduledComputers) {
    nextJob = {
      ...nextJob,
      steps: {
        ...nextJob.steps,
        runners: {
          ...runnersStep,
          scheduledComputers: cleanedStepList,
        },
      },
    };
  }
  const jobWithExtra = nextJob as AccountDeletionJob & {
    readonly scheduledComputers?: readonly ScheduledComputerWipe[];
  };
  if (Array.isArray(jobWithExtra.scheduledComputers)) {
    const cleanedTop = stripScheduledComputerLabels(jobWithExtra.scheduledComputers);
    if (cleanedTop !== jobWithExtra.scheduledComputers) {
      nextJob = { ...jobWithExtra, scheduledComputers: cleanedTop } as AccountDeletionJob;
    }
  }
  return nextJob;
}

function migrateJobSteps(job: AccountDeletionJob): AccountDeletionJob {
  const steps = { ...job.steps } as Record<AccountDeletionStepId, AccountDeletionStepState>;
  for (const id of ACCOUNT_DELETION_STEPS) {
    if (!steps[id]) {
      steps[id] = { status: job.status === "completed" ? "skipped" : "pending" };
    } else {
      steps[id] = migrateAccountDeletionStepState(
        steps[id] as AccountDeletionStepState & LegacyVaultStepFields
      );
    }
  }
  return stripCompletedJobScheduledComputerLabels({ ...job, steps });
}

/** Missing → empty; corrupt / wrong shape throws (fail closed). */
function parseJobs(parsed: Record<string, unknown> | null, path: string): AccountDeletionJobFile {
  if (!parsed) return emptyStore();
  const file = parsed as AccountDeletionJobFile;
  if (!Array.isArray(file.jobs)) {
    throw new Error(`corrupt account-deletion jobs store (expected jobs array): ${path}`);
  }
  return {
    version: 1,
    jobs: file.jobs.map((job) => migrateJobSteps(job)),
  };
}

async function loadJobs(path: string, env?: NodeJS.ProcessEnv): Promise<AccountDeletionJobFile> {
  return parseJobs(await readJsonObjectFile(path, env), path);
}

const isOpenStatus = (status: AccountDeletionJobStatus): boolean =>
  status === "pending" || status === "in_progress" || status === "failed";

export class AccountDeletionJobStoreService extends Context.Service<
  AccountDeletionJobStoreService,
  {
    readonly path: string;
    readonly get: (
      jobId: string
    ) => Effect.Effect<AccountDeletionJob | undefined, AccountDeletionJobStoreError>;
    readonly findOpenByUserId: (
      clawqlUserId: string,
      filter?: {
        readonly scope?: AccountDeletionScope;
        readonly orgId?: string;
      }
    ) => Effect.Effect<AccountDeletionJob | undefined, AccountDeletionJobStoreError>;
    /** True once a job that deleted this org has finished. An unfinished job can still resume. */
    readonly wasOrgDeleted: (orgId: string) => Effect.Effect<boolean, AccountDeletionJobStoreError>;
    readonly create: (
      job: AccountDeletionJob
    ) => Effect.Effect<AccountDeletionJob, AccountDeletionJobStoreError>;
    readonly save: (
      job: AccountDeletionJob
    ) => Effect.Effect<AccountDeletionJob, AccountDeletionJobStoreError>;
  }
>()("clawql/AccountDeletionJobStoreService") {}

export function createAccountDeletionJobStoreLayer(
  options: AccountDeletionJobStoreOptions
): Layer.Layer<AccountDeletionJobStoreService> {
  const mutex = Semaphore.makeUnsafe(1);

  const load = (): Effect.Effect<AccountDeletionJobFile, AccountDeletionJobStoreError> =>
    Effect.tryPromise({
      try: () => loadJobs(options.path, options.env),
      catch: (cause) =>
        new AccountDeletionJobStoreError({
          reason: `Failed to load deletion jobs: ${errMsg(cause)}`,
          cause,
        }),
    });

  const mutate = <A>(
    fn: (
      store: AccountDeletionJobFile
    ) => Effect.Effect<{ store: AccountDeletionJobFile; value: A }, AccountDeletionJobStoreError>
  ): Effect.Effect<A, AccountDeletionJobStoreError> =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        let value: A | undefined;
        yield* Effect.tryPromise({
          try: () =>
            updateJsonObject(
              options.path,
              async (current) => {
                const parsed = parseJobs(current, options.path);
                const changed = await Effect.runPromise(fn(parsed));
                value = changed.value;
                return changed.store;
              },
              options.env
            ),
          catch: (cause) =>
            new AccountDeletionJobStoreError({
              reason: `Failed to save deletion jobs: ${errMsg(cause)}`,
              cause,
            }),
        });
        return value as A;
      })
    );

  return Layer.succeed(
    AccountDeletionJobStoreService,
    AccountDeletionJobStoreService.of({
      path: options.path,
      get: (jobId) =>
        load().pipe(Effect.map((file) => file.jobs.find((j) => j.jobId === jobId.trim()))),
      findOpenByUserId: (clawqlUserId, filter) =>
        load().pipe(
          Effect.map((file) =>
            file.jobs.find((j) => {
              if (j.clawqlUserId !== clawqlUserId.trim() || !isOpenStatus(j.status)) return false;
              const scope = j.scope ?? "account";
              if (filter?.scope && scope !== filter.scope) return false;
              if (filter?.orgId) {
                const orgId = filter.orgId.trim().toLowerCase();
                if (!j.orgIds.map((id) => id.toLowerCase()).includes(orgId)) return false;
              }
              return true;
            })
          )
        ),
      wasOrgDeleted: (orgId) =>
        load().pipe(
          Effect.map((file) =>
            file.jobs.some(
              (j) =>
                j.status === "completed" &&
                j.orgIds.some((id) => id.toLowerCase() === orgId.trim().toLowerCase())
            )
          )
        ),
      create: (job) => {
        const sanitized = stripCompletedJobScheduledComputerLabels(job);
        return mutate((file) =>
          Effect.succeed({
            store: {
              version: 1 as const,
              jobs: [
                ...file.jobs.map((j) => stripCompletedJobScheduledComputerLabels(j)),
                sanitized,
              ],
            },
            value: sanitized,
          })
        );
      },
      save: (job) => {
        const sanitized = stripCompletedJobScheduledComputerLabels(job);
        return mutate((file) =>
          Effect.succeed({
            store: {
              version: 1 as const,
              jobs: file.jobs.some((j) => j.jobId === sanitized.jobId)
                ? file.jobs.map((j) =>
                    j.jobId === sanitized.jobId
                      ? sanitized
                      : stripCompletedJobScheduledComputerLabels(j)
                  )
                : [...file.jobs.map((j) => stripCompletedJobScheduledComputerLabels(j)), sanitized],
            },
            value: sanitized,
          })
        );
      },
    })
  );
}

export function accountDeletionJobStoreLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<AccountDeletionJobStoreService> {
  const path = Effect.runSync(defaultAccountDeletionJobsPathEffect(env));
  return createAccountDeletionJobStoreLayer({ path, env });
}
