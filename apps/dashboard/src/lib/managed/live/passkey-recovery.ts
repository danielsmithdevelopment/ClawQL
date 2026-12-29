/**
 * Lost-all-passkeys recovery — notify admins, hold for cancel, then clear one subject.
 * Credentials are not cleared during the hold. See docs/support/passkey-recovery.md.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { getOrg, sendTransactionalEmail } from "clawql-payments";
import { Effect } from "effect";

import { resolveConsoleOrigin } from "@/lib/managed/console-origin";
import { orgScopedHomeEffect } from "@/lib/managed/org-home";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";

export const PASSKEY_RECOVERY_HOLD_MS_DEFAULT = 24 * 60 * 60 * 1000;

export type PasskeyRecoveryStatus = "pending" | "completing" | "cancelled" | "completed";

export type PasskeyRecoveryNotice = {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly sentAt: string;
};

export type PasskeyRecoveryRequest = {
  readonly id: string;
  readonly orgId: string;
  readonly subjectId: string;
  readonly subjectEmail: string;
  readonly requestedBy: string;
  readonly reason: string;
  readonly status: PasskeyRecoveryStatus;
  readonly createdAt: string;
  readonly holdUntil: string;
  readonly completingAt?: string;
  readonly cancelledAt?: string;
  readonly cancelledBy?: string;
  readonly completedAt?: string;
  readonly notices: readonly PasskeyRecoveryNotice[];
};

export class PasskeyRecoveryError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "PasskeyRecoveryError";
    this.status = status;
    this.code = code;
  }
}

function homeRoot(env: NodeJS.ProcessEnv): string {
  return (
    env.CLAWQL_HOME?.trim() ||
    env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim() ||
    join(process.cwd(), ".clawql")
  );
}

function orgHome(orgId: string, env: NodeJS.ProcessEnv): string {
  return Effect.runSync(orgScopedHomeEffect({ home: homeRoot(env), orgId, env }));
}

function storePath(orgId: string, env: NodeJS.ProcessEnv): string {
  return join(orgHome(orgId, env), "Dashboard", "passkey-recovery.json");
}

function credentialsPath(orgId: string, env: NodeJS.ProcessEnv): string {
  return join(orgHome(orgId, env), "Dashboard", "webauthn-credentials.json");
}

export function passkeyRecoveryHoldMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_PASSKEY_RECOVERY_HOLD_MS?.trim();
  if (!raw) return PASSKEY_RECOVERY_HOLD_MS_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : PASSKEY_RECOVERY_HOLD_MS_DEFAULT;
}

function parseRequests(parsed: Record<string, unknown> | null): PasskeyRecoveryRequest[] {
  if (!parsed) return [];
  const raw = parsed as { requests?: PasskeyRecoveryRequest[] };
  return Array.isArray(raw.requests) ? [...raw.requests] : [];
}

async function readStore(orgId: string, env: NodeJS.ProcessEnv): Promise<PasskeyRecoveryRequest[]> {
  return parseRequests(await readJsonObjectFile(storePath(orgId, env), env));
}

async function mutateStore<T>(
  orgId: string,
  env: NodeJS.ProcessEnv,
  change: (requests: PasskeyRecoveryRequest[]) => {
    readonly requests: PasskeyRecoveryRequest[];
    readonly result: T;
  }
): Promise<T> {
  const path = storePath(orgId, env);
  let result!: T;
  await updateJsonObject(
    path,
    (parsed) => {
      const out = change(parseRequests(parsed));
      result = out.result;
      return { requests: out.requests };
    },
    env
  );
  return result;
}

function supportTokenMatches(provided: string, env: NodeJS.ProcessEnv): boolean {
  const expected = env.CLAWQL_SUPPORT_RECOVERY_TOKEN?.trim() ?? "";
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function profileUrl(env: NodeJS.ProcessEnv): string | null {
  try {
    return `${resolveConsoleOrigin(env)}/profile`;
  } catch {
    return null;
  }
}

/** Deliver each notice and return how many were accepted. Never throws. */
async function notify(
  notices: readonly PasskeyRecoveryNotice[],
  request: { readonly orgId: string; readonly orgName?: string; readonly requestedBy: string },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const url = env.CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL?.trim();
  const sent = await Promise.all(
    notices.map(async (notice) => {
      if (url) {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(notice),
        }).catch(() => undefined);
        return res?.ok === true;
      }
      const settingsUrl = profileUrl(env);
      if (!settingsUrl) return false;
      const result = await sendTransactionalEmail(
        {
          kind: "security_change",
          toEmail: notice.to,
          orgId: request.orgId,
          orgName: request.orgName,
          changeSummary: notice.body.replace(/\.$/, ""),
          actorLabel: request.requestedBy,
          occurredAt: notice.sentAt,
          settingsUrl,
        },
        env
      ).catch(() => undefined);
      return result?.ok === true && !result.dryRun;
    })
  );
  return sent.filter(Boolean).length;
}

export const listPasskeyRecoveryEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly PasskeyRecoveryRequest[], PasskeyRecoveryError> =>
  Effect.tryPromise({
    try: () => readStore(input.orgId, input.env ?? process.env),
    catch: (cause) =>
      new PasskeyRecoveryError(
        cause instanceof Error ? cause.message : "recovery_store_unreadable",
        500,
        "recovery_store_unreadable"
      ),
  });

export const requestPasskeyRecoveryEffect = (input: {
  readonly orgId: string;
  readonly subjectId: string;
  readonly subjectEmail: string;
  readonly requestedBy: string;
  readonly reason: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<
  PasskeyRecoveryRequest & { readonly noticesSent: number },
  PasskeyRecoveryError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const reason = input.reason.trim();
    if (reason.length < 8) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Reason required (min 8 characters)", 400, "reason_required")
      );
    }
    const org = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    const now = input.nowMs ?? Date.now();
    const holdUntil = new Date(now + passkeyRecoveryHoldMs(env)).toISOString();
    const id = `pkr_${randomBytes(6).toString("hex")}`;
    const recipients = new Set<string>();
    if (input.subjectEmail.trim()) recipients.add(input.subjectEmail.trim().toLowerCase());
    for (const member of org?.members ?? []) {
      if (member.status && member.status !== "active") continue;
      if (member.orgRole !== "billing_admin" && member.orgRole !== "manager") continue;
      if (member.email?.trim()) recipients.add(member.email.trim().toLowerCase());
    }
    const notices: PasskeyRecoveryNotice[] = [...recipients].map((to) => ({
      to,
      subject: `Passkey recovery requested for ${input.orgId}`,
      body: `A passkey recovery reset was requested for org ${input.orgId} (ticket ${id}). Credentials will not be cleared until ${holdUntil}. Reply to support with a clear cancel request to stop the reset.`,
      sentAt: new Date(now).toISOString(),
    }));
    const record: PasskeyRecoveryRequest = {
      id,
      orgId: input.orgId,
      subjectId: input.subjectId,
      subjectEmail: input.subjectEmail,
      requestedBy: input.requestedBy,
      reason,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      holdUntil,
      notices,
    };
    yield* Effect.tryPromise({
      try: () =>
        mutateStore(input.orgId, env, (existing) => ({
          requests: [record, ...existing],
          result: undefined,
        })),
      catch: (cause) =>
        new PasskeyRecoveryError(
          cause instanceof Error ? cause.message : "recovery_write_failed",
          500,
          "recovery_write_failed"
        ),
    });
    const delivered = yield* Effect.promise(() =>
      notify(
        notices,
        { orgId: input.orgId, orgName: org?.displayName, requestedBy: input.requestedBy },
        env
      )
    );
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.requestedBy,
        action: "passkey.recovery.request",
        outcome: `Recovery ${id} pending until ${holdUntil}; ${notices.length} notices recorded, ${delivered} sent`,
        tone: "warn",
      },
      env
    );
    return { ...record, noticesSent: delivered };
  });

export const cancelPasskeyRecoveryEffect = (input: {
  readonly orgId: string;
  readonly requestId: string;
  readonly cancelledBy: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<PasskeyRecoveryRequest, PasskeyRecoveryError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.nowMs ?? Date.now();
    const next = yield* Effect.tryPromise({
      try: () =>
        mutateStore(input.orgId, env, (requests) => {
          const idx = requests.findIndex((row) => row.id === input.requestId);
          if (idx < 0) {
            throw new PasskeyRecoveryError("Recovery request not found", 404, "not_found");
          }
          const current = requests[idx]!;
          if (current.status !== "pending") {
            throw new PasskeyRecoveryError(
              "Recovery request is no longer pending",
              409,
              "not_pending"
            );
          }
          if (now >= Date.parse(current.holdUntil)) {
            throw new PasskeyRecoveryError("Cancel window has ended", 409, "hold_elapsed");
          }
          const updated: PasskeyRecoveryRequest = {
            ...current,
            status: "cancelled",
            cancelledAt: new Date(now).toISOString(),
            cancelledBy: input.cancelledBy,
          };
          const out = [...requests];
          out[idx] = updated;
          return { requests: out, result: updated };
        }),
      catch: (cause) =>
        cause instanceof PasskeyRecoveryError
          ? cause
          : new PasskeyRecoveryError(
              cause instanceof Error ? cause.message : "recovery_write_failed",
              500,
              "recovery_write_failed"
            ),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.cancelledBy,
        action: "passkey.recovery.cancel",
        outcome: `Recovery ${next.id} cancelled; credentials unchanged`,
        tone: "ok",
      },
      input.env
    );
    return next;
  });

export const completePasskeyRecoveryEffect = (input: {
  readonly orgId: string;
  readonly requestId: string;
  readonly supportToken: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
  /** Test-only hook invoked after persisting `"completing"` and before removing old passkeys. */
  readonly beforeClearCredentialsForTests?: () => void | Promise<void>;
}): Effect.Effect<{ request: PasskeyRecoveryRequest; removed: number }, PasskeyRecoveryError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!supportTokenMatches(input.supportToken, env)) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Support recovery token required", 403, "support_token_required")
      );
    }
    const now = input.nowMs ?? Date.now();
    // Phase 1: transition pending -> completing (or resume an interrupted completing attempt).
    // Never mark completed until old passkeys are removed so a crash in between is safely retryable.
    const completing = yield* Effect.tryPromise({
      try: () =>
        mutateStore(input.orgId, env, (requests) => {
          const idx = requests.findIndex((row) => row.id === input.requestId);
          if (idx < 0) {
            throw new PasskeyRecoveryError("Recovery request not found", 404, "not_found");
          }
          const current = requests[idx]!;
          if (current.status === "cancelled") {
            throw new PasskeyRecoveryError(
              "Recovery was cancelled; credentials unchanged",
              409,
              "cancelled"
            );
          }
          if (current.status === "completed") {
            throw new PasskeyRecoveryError(
              "Recovery request is no longer pending",
              409,
              "not_pending"
            );
          }
          if (current.status === "pending" && now < Date.parse(current.holdUntil)) {
            throw new PasskeyRecoveryError("Waiting period has not ended", 409, "hold_active");
          }
          const inFlight: PasskeyRecoveryRequest =
            current.status === "completing"
              ? {
                  ...current,
                  completingAt: current.completingAt ?? new Date(now).toISOString(),
                }
              : {
                  ...current,
                  status: "completing",
                  completingAt: new Date(now).toISOString(),
                };
          const out = [...requests];
          out[idx] = inFlight;
          return { requests: out, result: inFlight };
        }),
      catch: (cause) =>
        cause instanceof PasskeyRecoveryError
          ? cause
          : new PasskeyRecoveryError(
              cause instanceof Error ? cause.message : "recovery_write_failed",
              500,
              "recovery_write_failed"
            ),
    });

    if (input.beforeClearCredentialsForTests) {
      yield* Effect.tryPromise({
        try: () => Promise.resolve(input.beforeClearCredentialsForTests!()),
        catch: (cause) =>
          cause instanceof PasskeyRecoveryError
            ? cause
            : new PasskeyRecoveryError(
                cause instanceof Error ? cause.message : "credential_clear_failed",
                500,
                "credential_clear_failed"
              ),
      });
    }

    // Phase 2: remove old passkeys (idempotent if a prior crashed attempt already removed them).
    const removed = yield* Effect.tryPromise({
      try: async () => {
        const path = credentialsPath(input.orgId, env);
        let dropped = 0;
        await updateJsonObject(
          path,
          (parsed) => {
            dropped = 0;
            const raw = parsed as { credentials?: Array<{ subjectId?: string }> } | null;
            const credentials = Array.isArray(raw?.credentials) ? raw.credentials : [];
            const kept = credentials.filter((row) => row.subjectId !== completing.subjectId);
            dropped = credentials.length - kept.length;
            return { credentials: kept };
          },
          env
        );
        return dropped;
      },
      catch: (cause) =>
        new PasskeyRecoveryError(
          cause instanceof Error ? cause.message : "credential_clear_failed",
          500,
          "credential_clear_failed"
        ),
    });

    // Phase 3: mark completed ONLY after old passkeys have been durably removed.
    const next = yield* Effect.tryPromise({
      try: () =>
        mutateStore(input.orgId, env, (requests) => {
          const idx = requests.findIndex((row) => row.id === input.requestId);
          if (idx < 0) {
            throw new PasskeyRecoveryError("Recovery request not found", 404, "not_found");
          }
          const current = requests[idx]!;
          const completed: PasskeyRecoveryRequest = {
            ...current,
            status: "completed",
            completedAt: current.completedAt ?? new Date(now).toISOString(),
          };
          const out = [...requests];
          out[idx] = completed;
          return { requests: out, result: completed };
        }),
      catch: (cause) =>
        cause instanceof PasskeyRecoveryError
          ? cause
          : new PasskeyRecoveryError(
              cause instanceof Error ? cause.message : "recovery_write_failed",
              500,
              "recovery_write_failed"
            ),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: "support",
        action: "passkey.recovery.complete",
        outcome: `Recovery ${next.id} cleared ${removed} credential rows for the subject`,
        tone: "warn",
      },
      input.env
    );
    return { request: next, removed };
  });
