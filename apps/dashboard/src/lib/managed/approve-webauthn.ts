/**
 * Passkey WebAuthn step-up for managed review approve (audit AA2 / BB2).
 * Challenges are one-time and bound to (userId, review id, kind, decision, changeHash).
 * Assertions are verified against enrolled public keys under $CLAWQL_HOME.
 *
 * Without FIDO MDS attestation allowlisting we call these "passkeys" — synced /
 * virtual authenticators can satisfy UV, so "device-bound" is not claimed (BB2).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";

import { isHostedMultiTenant } from "@/lib/managed/hosted-mode";
import { orgScopedHomeEffect } from "@/lib/managed/org-home";

export type ApproveCredentialRecord = {
  readonly subjectId: string;
  readonly credentialId: string;
  readonly publicKeyBase64Url: string;
  readonly counter: number;
  readonly label?: string;
  readonly canApprove: boolean;
  readonly enrolledAt: string;
  readonly transports?: string[];
};

export type ApproveChallengeRecord = {
  readonly challenge: string;
  readonly userId: string;
  readonly reviewId: string;
  readonly kind: string;
  readonly decision: string;
  /** Parked change argsHash / source content hash (BB3). Empty when not applicable. */
  readonly changeHash: string;
  readonly expiresAtMs: number;
};

/** Default max age (seconds) of auth_time / iat for first-passkey enrollment (BB2). */
export const FIRST_PASSKEY_RECENT_AUTH_SECONDS = 300;

/** Org rule: keep at least two approver keys (mirrors e2e KEY-04 / `/api/e2e/keys` remove). */
export const MIN_APPROVER_KEYS = 2;

/** Default max age for fresh sign-in alternate gate on passkey revoke. */
export const REVOKE_FRESH_SIGN_IN_SECONDS = 300;

export const REVOKE_REVIEW_ID = "__revoke__";
export const REVOKE_KIND = "revoke";
export const REVOKE_DECISION = "revoke";

function clawqlHomeRoot(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CLAWQL_HOME?.trim() ||
    env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim() ||
    join(process.env.HOME || "/tmp", ".ClawQL")
  );
}

/** Org-scoped home for WebAuthn / challenge stores (CC1). */
function clawqlHome(
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): string {
  return Effect.runSync(
    orgScopedHomeEffect({ home: clawqlHomeRoot(env), orgId, env }),
  );
}

function credentialsPath(
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): string {
  return join(clawqlHome(env, orgId), "Dashboard", "webauthn-credentials.json");
}

function challengesDir(
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): string {
  return join(clawqlHome(env, orgId), "Dashboard", "approve-challenges");
}

function challengeFile(
  challenge: string,
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): string {
  const hash = createHash("sha256").update(challenge).digest("hex").slice(0, 32);
  return join(challengesDir(env, orgId), `${hash}.json`);
}

function enrollmentAuditPath(
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): string {
  return join(clawqlHome(env, orgId), "Dashboard", "passkey-enrollments.jsonl");
}

/**
 * Recent interactive sign-in time from a JWT (CC2).
 * Prefer `auth_time`, else the latest `amr[].timestamp` (Supabase includes these on password/OAuth).
 * Do **not** fall back to `iat` — refresh reissues access tokens and would weaken first-passkey gating.
 */
export function accessTokenAuthTimeSec(accessToken: string | undefined | null): number | undefined {
  const token = accessToken?.trim();
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      auth_time?: number;
      iat?: number;
      amr?: Array<string | { method?: string; timestamp?: number }>;
    };
    if (typeof payload.auth_time === "number" && Number.isFinite(payload.auth_time)) {
      return payload.auth_time;
    }
    let amrMax: number | undefined;
    if (Array.isArray(payload.amr)) {
      for (const entry of payload.amr) {
        if (entry && typeof entry === "object" && typeof entry.timestamp === "number") {
          const ts = entry.timestamp;
          if (!Number.isFinite(ts)) continue;
          amrMax = amrMax == null ? ts : Math.max(amrMax, ts);
        }
      }
    }
    if (amrMax != null) return amrMax;
    // Explicitly ignore iat (CC2).
    return undefined;
  } catch {
    return undefined;
  }
}

export function recentAuthSatisfied(
  authTimeSec: number | undefined,
  maxAgeSec: number = FIRST_PASSKEY_RECENT_AUTH_SECONDS,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (authTimeSec == null || !Number.isFinite(authTimeSec)) return false;
  return nowSec - authTimeSec <= maxAgeSec && nowSec - authTimeSec >= 0;
}

async function readCredentials(
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): Promise<ApproveCredentialRecord[]> {
  try {
    const raw = await readFile(credentialsPath(env, orgId), "utf8");
    const parsed = JSON.parse(raw) as { credentials?: ApproveCredentialRecord[] };
    return Array.isArray(parsed.credentials) ? parsed.credentials : [];
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw e;
  }
}

async function writeCredentials(
  credentials: ApproveCredentialRecord[],
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): Promise<void> {
  const path = credentialsPath(env, orgId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ credentials }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export function listApproveCredentialsEffect(
  subjectId: string,
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): Effect.Effect<ApproveCredentialRecord[], Error> {
  return Effect.tryPromise({
    try: async () => {
      const all = await readCredentials(env, orgId);
      return all.filter((c) => c.subjectId === subjectId && c.canApprove);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function enrollApproveCredentialEffect(
  input: Omit<ApproveCredentialRecord, "enrolledAt" | "canApprove"> & {
    readonly canApprove?: boolean;
    readonly orgId?: string | null;
  },
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<ApproveCredentialRecord, Error> {
  return Effect.tryPromise({
    try: async () => {
      const orgId = input.orgId;
      const all = await readCredentials(env, orgId);
      const record: ApproveCredentialRecord = {
        subjectId: input.subjectId,
        credentialId: input.credentialId,
        publicKeyBase64Url: input.publicKeyBase64Url,
        counter: input.counter,
        label: input.label,
        canApprove: input.canApprove !== false,
        enrolledAt: new Date().toISOString(),
        transports: input.transports,
      };
      const next = all.filter((c) => c.credentialId !== record.credentialId);
      next.push(record);
      await writeCredentials(next, env, orgId);
      return record;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/**
 * Remove an enrolled approver credential from the WebAuthn store under `$CLAWQL_HOME`.
 * Callers must enforce the two-key rule and confirmation gate before invoking.
 */
export function revokeApproveCredentialEffect(
  input: {
    readonly subjectId: string;
    readonly credentialId: string;
    readonly orgId?: string | null;
  },
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<ApproveCredentialRecord, Error> {
  return Effect.tryPromise({
    try: async () => {
      const orgId = input.orgId;
      const credentialId = input.credentialId.trim();
      if (!credentialId) {
        throw new Error("credential_id_required");
      }
      const all = await readCredentials(env, orgId);
      const target = all.find(
        (c) => c.subjectId === input.subjectId && c.credentialId === credentialId,
      );
      if (!target) {
        throw new Error("credential_not_found");
      }
      const next = all.filter((c) => c.credentialId !== credentialId);
      await writeCredentials(next, env, orgId);
      return target;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** True when revoking `credentialId` would leave fewer than {@link MIN_APPROVER_KEYS} approver keys. */
export function wouldViolateTwoKeyRule(
  credentials: readonly ApproveCredentialRecord[],
  subjectId: string,
  credentialId: string,
): boolean {
  const approvers = credentials.filter((c) => c.subjectId === subjectId && c.canApprove);
  const remaining = approvers.filter((c) => c.credentialId !== credentialId.trim());
  return remaining.length < MIN_APPROVER_KEYS;
}

export function updateCredentialCounterEffect(
  credentialId: string,
  counter: number,
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null,
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: async () => {
      const all = await readCredentials(env, orgId);
      const next = all.map((c) =>
        c.credentialId === credentialId ? { ...c, counter } : c,
      );
      await writeCredentials(next, env, orgId);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export type ApproveChallengeOptions = {
  readonly options: Record<string, unknown>;
  readonly challenge: string;
};

export function issueApproveChallengeEffect(input: {
  readonly userId: string;
  readonly reviewId: string;
  readonly kind: string;
  readonly decision: string;
  readonly changeHash: string;
  readonly rpId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  /** Exclude these credential ids from allowCredentials (revoke must use a different key). */
  readonly excludeCredentialIds?: readonly string[];
}): Effect.Effect<ApproveChallengeOptions, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const orgId = input.orgId;
      const exclude = new Set(
        (input.excludeCredentialIds ?? []).map((id) => id.trim()).filter(Boolean),
      );
      const creds = (await readCredentials(env, orgId)).filter(
        (c) =>
          c.subjectId === input.userId &&
          c.canApprove &&
          !exclude.has(c.credentialId),
      );
      if (creds.length === 0) {
        throw new Error(
          exclude.size > 0
            ? "no_other_passkey — prove a different enrolled passkey"
            : "no_passkey — register a passkey before approving",
        );
      }
      const changeHash = input.changeHash.trim();
      if (!changeHash) {
        throw new Error("approve_challenge_missing_change_hash");
      }
      const sw = await import("@simplewebauthn/server");
      const options = await sw.generateAuthenticationOptions({
        rpID: input.rpId,
        userVerification: "required",
        allowCredentials: creds.map((c) => ({
          id: c.credentialId,
          transports: (c.transports ?? ["usb", "internal"]) as (
            | "usb"
            | "nfc"
            | "ble"
            | "internal"
            | "hybrid"
          )[],
        })),
      });
      const record: ApproveChallengeRecord = {
        challenge: options.challenge,
        userId: input.userId,
        reviewId: input.reviewId,
        kind: input.kind,
        decision: input.decision,
        changeHash,
        expiresAtMs: Date.now() + 5 * 60_000,
      };
      await mkdir(challengesDir(env, orgId), { recursive: true, mode: 0o700 });
      const path = challengeFile(record.challenge, env, orgId);
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      await rename(tmp, path);
      return { options: options as unknown as Record<string, unknown>, challenge: options.challenge };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function consumeApproveChallengeEffect(input: {
  readonly challenge: string;
  readonly userId: string;
  readonly reviewId: string;
  readonly kind: string;
  readonly decision: string;
  readonly changeHash?: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ApproveChallengeRecord, Error> {
  return Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const path = challengeFile(input.challenge, env, input.orgId);
      let raw: string;
      try {
        raw = await readFile(path, "utf8");
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new Error("approve_challenge_not_found_or_consumed");
        }
        throw e;
      }
      // Consume first (rename away) so concurrent verifies cannot reuse.
      const consumed = `${path}.consumed.${Date.now()}`;
      await rename(path, consumed);
      try {
        await unlink(consumed);
      } catch {
        /* best-effort */
      }
      const record = JSON.parse(raw) as ApproveChallengeRecord;
      if (record.expiresAtMs < Date.now()) {
        throw new Error("approve_challenge_expired");
      }
      if (
        record.userId !== input.userId ||
        record.reviewId !== input.reviewId ||
        record.kind !== input.kind ||
        record.decision !== input.decision
      ) {
        throw new Error("approve_challenge_binding_mismatch");
      }
      const expectedHash = (record.changeHash ?? "").trim();
      const gotHash = (input.changeHash ?? expectedHash).trim();
      if (expectedHash && gotHash !== expectedHash) {
        throw new Error("approve_challenge_change_hash_mismatch");
      }
      return record;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export function verifyApproveAssertionEffect(input: {
  readonly userId: string;
  readonly reviewId: string;
  readonly kind: string;
  readonly decision: string;
  readonly changeHash: string;
  readonly response: unknown;
  readonly rpId: string;
  readonly origin: string | string[];
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly credentialId: string }, Error> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId;
    const response = input.response as {
      id?: string;
      rawId?: string;
      response?: { clientDataJSON?: string };
    };
    const credentialId = String(response.id ?? response.rawId ?? "").trim();
    if (!credentialId) {
      return yield* Effect.fail(new Error("webauthn_response_missing_id"));
    }

    // Extract challenge from clientDataJSON before consume (need the challenge string).
    const clientDataB64 = response.response?.clientDataJSON;
    if (!clientDataB64 || typeof clientDataB64 !== "string") {
      return yield* Effect.fail(new Error("webauthn_client_data_missing"));
    }
    const clientData = JSON.parse(
      Buffer.from(clientDataB64, "base64url").toString("utf8"),
    ) as { challenge?: string };
    const challenge = clientData.challenge?.trim();
    if (!challenge) {
      return yield* Effect.fail(new Error("webauthn_challenge_missing"));
    }

    yield* consumeApproveChallengeEffect({
      challenge,
      userId: input.userId,
      reviewId: input.reviewId,
      kind: input.kind,
      decision: input.decision,
      changeHash: input.changeHash,
      orgId,
      env,
    });

    const creds = yield* listApproveCredentialsEffect(input.userId, env, orgId);
    const cred = creds.find((c) => c.credentialId === credentialId);
    if (!cred) {
      return yield* Effect.fail(new Error("webauthn_credential_not_registered_for_approver"));
    }

    const { createSimpleWebAuthnVerifier, publicKeyFromPasskeyRecord } = yield* Effect.tryPromise({
      try: () => import("clawql-auth/step-up"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const verifier = createSimpleWebAuthnVerifier({
      rpId: input.rpId,
      origin: input.origin,
    });

    const result = yield* Effect.tryPromise({
      try: () =>
        verifier.verifyAssertion({
          assertion: input.response,
          expectedChallenge: challenge,
          rpId: input.rpId,
          credential: {
            id: cred.credentialId,
            publicKey: publicKeyFromPasskeyRecord(cred.publicKeyBase64Url),
            counter: cred.counter,
            transports: cred.transports,
          },
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (typeof result.newCounter === "number") {
      yield* updateCredentialCounterEffect(cred.credentialId, result.newCounter, env, orgId);
    }
    return { credentialId: cred.credentialId };
  });
}

/** Authentication challenge proving possession of an already-enrolled passkey (BB2). */
export function issueEnrollGateChallengeEffect(input: {
  readonly userId: string;
  readonly rpId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ApproveChallengeOptions, Error> {
  return issueApproveChallengeEffect({
    userId: input.userId,
    reviewId: "__enroll_gate__",
    kind: "enroll_gate",
    decision: "enroll_gate",
    changeHash: "enroll_gate",
    rpId: input.rpId,
    orgId: input.orgId,
    env: input.env,
  });
}

/**
 * Issue a revoke confirmation challenge that excludes the target credential so
 * the user must assert a different enrolled approver key.
 */
export function issueRevokeChallengeEffect(input: {
  readonly userId: string;
  readonly credentialId: string;
  readonly rpId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  ApproveChallengeOptions & { readonly freshSignInAccepted: boolean },
  Error
> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId;
    const credentialId = input.credentialId.trim();
    if (!credentialId) {
      return yield* Effect.fail(new Error("credential_id_required"));
    }
    const all = yield* Effect.tryPromise({
      try: () => readCredentials(env, orgId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const target = all.find(
      (c) => c.subjectId === input.userId && c.credentialId === credentialId,
    );
    if (!target) {
      return yield* Effect.fail(new Error("credential_not_found"));
    }
    if (wouldViolateTwoKeyRule(all, input.userId, credentialId)) {
      return yield* Effect.fail(
        new Error(
          "two_key_rule — you must keep at least two security keys that can approve",
        ),
      );
    }
    const issued = yield* issueApproveChallengeEffect({
      userId: input.userId,
      reviewId: REVOKE_REVIEW_ID,
      kind: REVOKE_KIND,
      decision: REVOKE_DECISION,
      changeHash: credentialId,
      rpId: input.rpId,
      orgId,
      env,
      excludeCredentialIds: [credentialId],
    });
    return { ...issued, freshSignInAccepted: true };
  });
}

/**
 * Revoke an approver passkey after either:
 * - assertion with a *different* enrolled key (preferred when ≥2 keys exist), or
 * - fresh interactive sign-in within {@link REVOKE_FRESH_SIGN_IN_SECONDS}.
 */
export function verifyAndRevokeCredentialEffect(input: {
  readonly userId: string;
  readonly email: string;
  readonly orgId: string;
  readonly credentialId: string;
  readonly response?: unknown;
  readonly rpId: string;
  readonly origin: string | string[];
  readonly authTimeSec?: number;
  readonly freshSignInMaxAgeSec?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly revoked: ApproveCredentialRecord;
    readonly gate: "other_passkey" | "fresh_sign_in";
  },
  Error
> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId;
    const credentialId = input.credentialId.trim();
    if (!credentialId) {
      return yield* Effect.fail(new Error("credential_id_required"));
    }

    const all = yield* Effect.tryPromise({
      try: () => readCredentials(env, orgId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const target = all.find(
      (c) => c.subjectId === input.userId && c.credentialId === credentialId,
    );
    if (!target) {
      return yield* Effect.fail(new Error("credential_not_found"));
    }
    if (wouldViolateTwoKeyRule(all, input.userId, credentialId)) {
      yield* Effect.tryPromise({
        try: async () => {
          const { appendManagedAuditRuntimeEffect } = await import(
            "@/lib/managed/live/impersonation"
          );
          await Effect.runPromise(
            appendManagedAuditRuntimeEffect({
              orgId,
              actor: input.email || input.userId,
              action: "passkey.revoke",
              outcome: "Blocked — two-key rule",
              tone: "warn",
            }),
          );
        },
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.void));
      return yield* Effect.fail(
        new Error(
          "two_key_rule — you must keep at least two security keys that can approve",
        ),
      );
    }

    const otherApprovers = all.filter(
      (c) =>
        c.subjectId === input.userId &&
        c.canApprove &&
        c.credentialId !== credentialId,
    );
    const hasOtherKey = otherApprovers.length > 0;
    let gate: "other_passkey" | "fresh_sign_in";

    if (input.response != null) {
      const response = input.response as {
        id?: string;
        rawId?: string;
      };
      const assertedId = String(response.id ?? response.rawId ?? "").trim();
      if (assertedId && assertedId === credentialId) {
        return yield* Effect.fail(
          new Error("revoke_must_use_different_passkey — prove a different enrolled key"),
        );
      }
      yield* verifyApproveAssertionEffect({
        userId: input.userId,
        reviewId: REVOKE_REVIEW_ID,
        kind: REVOKE_KIND,
        decision: REVOKE_DECISION,
        changeHash: credentialId,
        response: input.response,
        rpId: input.rpId,
        origin: input.origin,
        orgId,
        env,
      });
      gate = "other_passkey";
    } else if (
      recentAuthSatisfied(
        input.authTimeSec,
        input.freshSignInMaxAgeSec ?? REVOKE_FRESH_SIGN_IN_SECONDS,
      )
    ) {
      // Alternate gate (same 5-minute window as org delete); client prefers other-key when available.
      gate = "fresh_sign_in";
    } else if (hasOtherKey) {
      return yield* Effect.fail(
        new Error(
          "other_passkey_required — prove a different enrolled passkey (or sign in again)",
        ),
      );
    } else {
      return yield* Effect.fail(
        new Error(
          "recent_sign_in_required — sign in again before revoking this passkey",
        ),
      );
    }

    const revoked = yield* revokeApproveCredentialEffect(
      { subjectId: input.userId, credentialId, orgId },
      env,
    );

    yield* Effect.tryPromise({
      try: async () => {
        const { appendManagedAuditRuntimeEffect } = await import(
          "@/lib/managed/live/impersonation"
        );
        await Effect.runPromise(
          appendManagedAuditRuntimeEffect({
            orgId,
            actor: input.email || input.userId,
            action: "passkey.revoke",
            outcome:
              gate === "other_passkey"
                ? `Revoked passkey (${revoked.label ?? "Passkey"}) after other-key confirmation`
                : `Revoked passkey (${revoked.label ?? "Passkey"}) after fresh sign-in`,
            tone: "ok",
          }),
        );
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.catch(() => Effect.void));

    return { revoked, gate };
  });
}

export function issueEnrollChallengeEffect(input: {
  readonly userId: string;
  readonly userName: string;
  readonly displayName: string;
  readonly rpId: string;
  readonly rpName?: string;
  /** Required when the user already has passkeys (BB2). */
  readonly gateResponse?: unknown;
  readonly origin?: string | string[];
  /** Required for first passkey: recent auth_time / iat (BB2). */
  readonly authTimeSec?: number;
  readonly firstKeyMaxAgeSec?: number;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly options: Record<string, unknown>; readonly challenge: string; readonly firstKey: boolean },
  Error
> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId;
    const existing = yield* Effect.tryPromise({
      try: async () =>
        (await readCredentials(env, orgId)).filter((c) => c.subjectId === input.userId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const firstKey = existing.length === 0;

    if (!firstKey) {
      if (input.gateResponse == null || !input.origin) {
        return yield* Effect.fail(
          new Error(
            "existing_passkey_required — prove an enrolled passkey (enroll_gate_challenge) before adding another",
          ),
        );
      }
      yield* verifyApproveAssertionEffect({
        userId: input.userId,
        reviewId: "__enroll_gate__",
        kind: "enroll_gate",
        decision: "enroll_gate",
        changeHash: "enroll_gate",
        response: input.gateResponse,
        rpId: input.rpId,
        origin: input.origin,
        orgId,
        env,
      });
    } else if (
      !recentAuthSatisfied(input.authTimeSec, input.firstKeyMaxAgeSec ?? FIRST_PASSKEY_RECENT_AUTH_SECONDS)
    ) {
      return yield* Effect.fail(
        new Error(
          "recent_sign_in_required — sign in again before enrolling your first passkey",
        ),
      );
    }

    const issued = yield* Effect.tryPromise({
      try: async () => {
        const sw = await import("@simplewebauthn/server");
        const options = await sw.generateRegistrationOptions({
          rpName: input.rpName ?? "Ontologiql",
          rpID: input.rpId,
          userName: input.userName,
          userDisplayName: input.displayName,
          userID: new TextEncoder().encode(input.userId),
          attestationType: "none",
          excludeCredentials: existing.map((c) => ({
            id: c.credentialId,
            transports: (c.transports ?? ["internal", "usb"]) as (
              | "usb"
              | "nfc"
              | "ble"
              | "internal"
              | "hybrid"
            )[],
          })),
          authenticatorSelection: {
            authenticatorAttachment: "cross-platform",
            residentKey: "preferred",
            userVerification: "required",
          },
        });
        const record: ApproveChallengeRecord = {
          challenge: options.challenge,
          userId: input.userId,
          reviewId: "__enroll__",
          kind: "enroll",
          decision: "enroll",
          changeHash: firstKey ? "enroll_first" : "enroll_additional",
          expiresAtMs: Date.now() + 5 * 60_000,
        };
        await mkdir(challengesDir(env, orgId), { recursive: true, mode: 0o700 });
        const path = challengeFile(record.challenge, env, orgId);
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
        await rename(tmp, path);
        return {
          options: options as unknown as Record<string, unknown>,
          challenge: options.challenge,
        };
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { ...issued, firstKey };
  });
}

export type PasskeyEnrollmentAudit = {
  readonly at: string;
  readonly userId: string;
  readonly email: string;
  readonly orgId: string;
  readonly credentialId: string;
  readonly label: string;
  readonly firstKey: boolean;
};

export function recordPasskeyEnrollmentEffect(
  event: PasskeyEnrollmentAudit,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const {
      AUDIT_CRYPTO_VERSION,
      encryptAuditDetails,
      getOrCreateOrgAuditKeyEffect,
    } = yield* Effect.promise(() => import("clawql-core"));
    const orgId = event.orgId?.trim() || "local";
    const key = yield* getOrCreateOrgAuditKeyEffect(orgId, env).pipe(
      Effect.mapError((cause) => new Error(cause.reason, { cause })),
    );
    const entryId = `pke_${randomBytes(8).toString("hex")}`;
    const encryptedDetails = encryptAuditDetails(
      {
        userId: event.userId,
        email: event.email,
        credentialId: event.credentialId,
        label: event.label,
        firstKey: event.firstKey,
      },
      key,
      { entryId, orgId, action: "passkey.enroll" },
    );
    const record = {
      entryId,
      orgId,
      timestamp: event.at,
      at: event.at,
      action: "passkey.enroll" as const,
      cryptoVersion: AUDIT_CRYPTO_VERSION,
      encryptedDetails,
    };
    yield* Effect.tryPromise({
      try: async () => {
        const path = enrollmentAuditPath(env, event.orgId);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
}

let passkeyNotifyWarnLogged = false;

/** CC3: warn once when production enrollments have no outbound notify URL. */
export function warnIfPasskeyEnrollNotifyUnset(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (passkeyNotifyWarnLogged) return;
  if ((env.NODE_ENV ?? "") !== "production") return;
  if (env.CLAWQL_E2E_HARNESS === "1") return;
  if (env.CLAWQL_PASSKEY_ENROLL_NOTIFY_URL?.trim()) return;
  passkeyNotifyWarnLogged = true;
  console.warn(
    "[clawql-dashboard] CLAWQL_PASSKEY_ENROLL_NOTIFY_URL is unset — passkey enrollments are recorded locally and in the managed audit feed but not emailed. Set the URL (and optional CLAWQL_ORG_ADMIN_NOTIFY_EMAILS) for outbound notices.",
  );
}

/**
 * Notify the enrollee + configured org-admin addresses (BB2 / CC3).
 * Always records to jsonl + managed audit feed; POSTs to CLAWQL_PASSKEY_ENROLL_NOTIFY_URL when set.
 */
export function notifyPasskeyEnrollmentEffect(
  event: PasskeyEnrollmentAudit,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<{ readonly notified: boolean }, Error> {
  return Effect.gen(function* () {
    warnIfPasskeyEnrollNotifyUnset(env);
    yield* recordPasskeyEnrollmentEffect(event, env);

    const { appendManagedAuditRuntimeEffect } = yield* Effect.tryPromise({
      try: () => import("@/lib/managed/live/impersonation"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect({
      orgId: event.orgId,
      actor: event.email || event.userId,
      action: "passkey.enroll",
      outcome: event.firstKey
        ? `First passkey enrolled (${event.label})`
        : `Additional passkey enrolled (${event.label})`,
      tone: "ok",
    });

    const webhook = env.CLAWQL_PASSKEY_ENROLL_NOTIFY_URL?.trim();
    const adminEmails = (env.CLAWQL_ORG_ADMIN_NOTIFY_EMAILS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!webhook) {
      return { notified: false };
    }
    yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(webhook, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "passkey_enrollment",
            channel: "email",
            ...event,
            notifyEmails: [event.email, ...adminEmails],
            wording:
              "Passkey enrolled (no FIDO attestation allowlist — not claimed device-bound)",
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`passkey_enroll_notify_http_${res.status}`);
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { notified: true };
  });
}

export function verifyEnrollResponseEffect(input: {
  readonly userId: string;
  readonly email: string;
  readonly orgId: string;
  readonly response: unknown;
  readonly rpId: string;
  readonly origin: string | string[];
  readonly label?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ApproveCredentialRecord, Error> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const response = input.response as { response?: { clientDataJSON?: string } };
    const clientDataB64 = response.response?.clientDataJSON;
    if (!clientDataB64 || typeof clientDataB64 !== "string") {
      return yield* Effect.fail(new Error("webauthn_client_data_missing"));
    }
    const clientData = JSON.parse(
      Buffer.from(clientDataB64, "base64url").toString("utf8"),
    ) as { challenge?: string };
    const challenge = clientData.challenge?.trim();
    if (!challenge) {
      return yield* Effect.fail(new Error("webauthn_challenge_missing"));
    }

    const orgId = input.orgId;
    const prior = yield* Effect.tryPromise({
      try: async () =>
        (await readCredentials(env, orgId)).filter((c) => c.subjectId === input.userId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const firstKey = prior.length === 0;

    yield* consumeApproveChallengeEffect({
      challenge,
      userId: input.userId,
      reviewId: "__enroll__",
      kind: "enroll",
      decision: "enroll",
      changeHash: firstKey ? "enroll_first" : "enroll_additional",
      orgId,
      env,
    });

    const { verifyPasskeyRegistrationEffect } = yield* Effect.tryPromise({
      try: () => import("clawql-auth/step-up"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const verified = yield* verifyPasskeyRegistrationEffect(
      { rpId: input.rpId, origin: input.origin },
      {
        response: input.response,
        expectedChallenge: challenge,
        rpId: input.rpId,
        origin: input.origin,
      },
    );

    const record = yield* enrollApproveCredentialEffect(
      {
        subjectId: input.userId,
        credentialId: verified.credentialId,
        publicKeyBase64Url: verified.publicKeyBase64Url,
        counter: verified.counter,
        label: input.label ?? "Passkey",
        canApprove: true,
        transports: verified.transports,
        orgId,
      },
      env,
    );

    yield* notifyPasskeyEnrollmentEffect(
      {
        at: record.enrolledAt,
        userId: input.userId,
        email: input.email,
        orgId: input.orgId,
        credentialId: record.credentialId,
        label: record.label ?? "Passkey",
        firstKey,
      },
      env,
    ).pipe(Effect.catch(() => Effect.void));

    return record;
  });
}

function fixtureReviewChangeHash(reviewId: string, kind: string): string {
  return createHash("sha256").update(`${kind}:${reviewId}:fixture`).digest("hex");
}

/** Resolve the change hash for a parked review item (BB3). */
export function resolveReviewChangeHashEffect(input: {
  readonly reviewId: string;
  readonly kind: "change" | "source";
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const home = yield* orgScopedHomeEffect({
      home: clawqlHomeRoot(env),
      orgId: input.orgId,
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const allowFixtureHash =
      env.CLAWQL_E2E_HARNESS === "1" ||
      (env.CLAWQL_MANAGED_DATA_SOURCE ?? "").trim().toLowerCase() === "fixture";

    if (input.kind === "change") {
      const { loadPendingExecution } = yield* Effect.tryPromise({
        try: () => import("clawql-api"),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const record = yield* Effect.tryPromise({
        try: () => loadPendingExecution(input.reviewId, home),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (record?.argsHash) return record.argsHash;
      if (allowFixtureHash) return fixtureReviewChangeHash(input.reviewId, input.kind);
      return yield* Effect.fail(new Error("review_change_hash_unavailable"));
    }
    const { readPendingSourceEffect } = yield* Effect.tryPromise({
      try: () => import("clawql-api/sources"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const source = yield* readPendingSourceEffect(input.reviewId, home);
    if (!source) {
      if (allowFixtureHash) return fixtureReviewChangeHash(input.reviewId, input.kind);
      return yield* Effect.fail(new Error("review_change_hash_unavailable"));
    }
    return createHash("sha256")
      .update(
        JSON.stringify({
          proposalId: source.proposalId,
          entry: source.entry,
          createdAt: source.createdAt,
          sampleOperations: source.sampleOperations,
        }),
      )
      .digest("hex");
  });
}

function requestHostname(req: Request): string {
  const host = (req.headers.get("host") ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  return host.replace(/:\d+$/, "");
}

function hostedConsoleHostname(env: NodeJS.ProcessEnv): string {
  const origin = env.CLAWQL_CONSOLE_ORIGIN?.trim() ?? "";
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return origin.replace(/^https?:\/\//, "").replace(/\/$/, "").toLowerCase();
  }
}

/** Hosted passkey calls must arrive on the configured console host. */
export function refuseHostedPasskeyHost(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): Response | null {
  if (!isHostedMultiTenant(env)) return null;
  const hostname = requestHostname(req);
  const allowed = hostedConsoleHostname(env);
  const rpId = env.CLAWQL_PASSKEY_RP_ID?.trim().toLowerCase() ?? "";
  if (hostname && (hostname === allowed || hostname === rpId)) return null;
  return Response.json({ error: "Forbidden host" }, { status: 403 });
}

export function rpIdFromRequest(req: Request, env: NodeJS.ProcessEnv = process.env): string {
  if (isHostedMultiTenant(env)) {
    const rpId = env.CLAWQL_PASSKEY_RP_ID?.trim();
    if (!rpId) {
      throw new Error("CLAWQL_PASSKEY_RP_ID is required when CLAWQL_MANAGED_MULTI_TENANT=1");
    }
    return rpId;
  }
  const hostname = requestHostname(req);
  if (!hostname || hostname === "127.0.0.1") return "localhost";
  return hostname;
}

export function originFromRequest(req: Request, env: NodeJS.ProcessEnv = process.env): string {
  if (isHostedMultiTenant(env)) {
    const origin = env.CLAWQL_CONSOLE_ORIGIN?.trim();
    if (!origin) {
      throw new Error("CLAWQL_CONSOLE_ORIGIN is required when CLAWQL_MANAGED_MULTI_TENANT=1");
    }
    return origin.replace(/\/$/, "");
  }
  const proto = (req.headers.get("x-forwarded-proto") ?? "http").split(",")[0]?.trim() || "http";
  const host = (req.headers.get("host") ?? "localhost").split(",")[0]?.trim() || "localhost";
  return `${proto}://${host}`;
}

/** Test helper: mint a random credential id placeholder (not a real key). */
export function randomCredentialIdForTests(): string {
  return randomBytes(16).toString("base64url");
}
