/**
 * Lost-all-passkeys recovery — notify admins, hold for cancel, then clear one subject.
 * Credentials are not cleared during the hold. See docs/support/passkey-recovery.md.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getOrg } from "clawql-payments";
import { Effect } from "effect";

import { orgScopedHomeEffect } from "@/lib/managed/org-home";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";

export const PASSKEY_RECOVERY_HOLD_MS_DEFAULT = 24 * 60 * 60 * 1000;

export type PasskeyRecoveryStatus = "pending" | "cancelled" | "completed";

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

async function readStore(orgId: string, env: NodeJS.ProcessEnv): Promise<PasskeyRecoveryRequest[]> {
  try {
    const raw = await readFile(storePath(orgId, env), "utf8");
    const parsed = JSON.parse(raw) as { requests?: PasskeyRecoveryRequest[] };
    return Array.isArray(parsed.requests) ? parsed.requests : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
}

async function writeStore(
  orgId: string,
  requests: PasskeyRecoveryRequest[],
  env: NodeJS.ProcessEnv
): Promise<void> {
  const path = storePath(orgId, env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ requests }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

function supportTokenMatches(provided: string, env: NodeJS.ProcessEnv): boolean {
  const expected = env.CLAWQL_SUPPORT_RECOVERY_TOKEN?.trim() ?? "";
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function notify(notices: PasskeyRecoveryNotice[], env: NodeJS.ProcessEnv): Promise<void> {
  const url = env.CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL?.trim();
  if (!url) return;
  for (const notice of notices) {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(notice),
    }).catch(() => undefined);
  }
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
}): Effect.Effect<PasskeyRecoveryRequest, PasskeyRecoveryError> =>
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
    const existing = yield* listPasskeyRecoveryEffect({ orgId: input.orgId, env });
    yield* Effect.tryPromise({
      try: () => writeStore(input.orgId, [record, ...existing], env),
      catch: (cause) =>
        new PasskeyRecoveryError(
          cause instanceof Error ? cause.message : "recovery_write_failed",
          500,
          "recovery_write_failed"
        ),
    });
    yield* Effect.tryPromise({
      try: () => notify(notices, env),
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.void));
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.orgId,
      actor: input.requestedBy,
      action: "passkey.recovery.request",
      outcome: `Recovery ${id} pending until ${holdUntil}; ${notices.length} admin notices recorded`,
      tone: "warn",
    });
    return record;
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
    const requests = [...(yield* listPasskeyRecoveryEffect({ orgId: input.orgId, env }))];
    const idx = requests.findIndex((row) => row.id === input.requestId);
    if (idx < 0) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Recovery request not found", 404, "not_found")
      );
    }
    const current = requests[idx]!;
    if (current.status !== "pending") {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Recovery request is no longer pending", 409, "not_pending")
      );
    }
    const now = input.nowMs ?? Date.now();
    if (now >= Date.parse(current.holdUntil)) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Cancel window has ended", 409, "hold_elapsed")
      );
    }
    const next: PasskeyRecoveryRequest = {
      ...current,
      status: "cancelled",
      cancelledAt: new Date(now).toISOString(),
      cancelledBy: input.cancelledBy,
    };
    requests[idx] = next;
    yield* Effect.tryPromise({
      try: () => writeStore(input.orgId, requests, env),
      catch: (cause) =>
        new PasskeyRecoveryError(
          cause instanceof Error ? cause.message : "recovery_write_failed",
          500,
          "recovery_write_failed"
        ),
    });
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.orgId,
      actor: input.cancelledBy,
      action: "passkey.recovery.cancel",
      outcome: `Recovery ${current.id} cancelled; credentials unchanged`,
      tone: "ok",
    });
    return next;
  });

export const completePasskeyRecoveryEffect = (input: {
  readonly orgId: string;
  readonly requestId: string;
  readonly supportToken: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<{ request: PasskeyRecoveryRequest; removed: number }, PasskeyRecoveryError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!supportTokenMatches(input.supportToken, env)) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Support recovery token required", 403, "support_token_required")
      );
    }
    const requests = [...(yield* listPasskeyRecoveryEffect({ orgId: input.orgId, env }))];
    const idx = requests.findIndex((row) => row.id === input.requestId);
    if (idx < 0) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Recovery request not found", 404, "not_found")
      );
    }
    const current = requests[idx]!;
    if (current.status === "cancelled") {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Recovery was cancelled; credentials unchanged", 409, "cancelled")
      );
    }
    if (current.status !== "pending") {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Recovery request is no longer pending", 409, "not_pending")
      );
    }
    const now = input.nowMs ?? Date.now();
    if (now < Date.parse(current.holdUntil)) {
      return yield* Effect.fail(
        new PasskeyRecoveryError("Waiting period has not ended", 409, "hold_active")
      );
    }
    const removed = yield* Effect.tryPromise({
      try: async () => {
        const path = credentialsPath(input.orgId, env);
        let credentials: Array<{ subjectId?: string }> = [];
        try {
          const raw = await readFile(path, "utf8");
          const parsed = JSON.parse(raw) as { credentials?: Array<{ subjectId?: string }> };
          credentials = Array.isArray(parsed.credentials) ? parsed.credentials : [];
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        }
        const kept = credentials.filter((row) => row.subjectId !== current.subjectId);
        const dropped = credentials.length - kept.length;
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, `${JSON.stringify({ credentials: kept }, null, 2)}\n`, {
          mode: 0o600,
        });
        await rename(tmp, path);
        return dropped;
      },
      catch: (cause) =>
        new PasskeyRecoveryError(
          cause instanceof Error ? cause.message : "credential_clear_failed",
          500,
          "credential_clear_failed"
        ),
    });
    const next: PasskeyRecoveryRequest = {
      ...current,
      status: "completed",
      completedAt: new Date(now).toISOString(),
    };
    requests[idx] = next;
    yield* Effect.tryPromise({
      try: () => writeStore(input.orgId, requests, env),
      catch: (cause) =>
        new PasskeyRecoveryError(
          cause instanceof Error ? cause.message : "recovery_write_failed",
          500,
          "recovery_write_failed"
        ),
    });
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.orgId,
      actor: "support",
      action: "passkey.recovery.complete",
      outcome: `Recovery ${current.id} cleared ${removed} credential rows for the subject`,
      tone: "warn",
    });
    return { request: next, removed };
  });
