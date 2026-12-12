/**
 * Production org delete request (fresh sign-in gate + admin).
 * No CLAWQL_E2E_HARNESS. Marker-file path records a *request* only —
 * do not claim erasure complete or issue a deletion certificate until
 * real job + billing cancel + certificate exist.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { accessTokenAuthTimeSec } from "@/lib/managed/approve-webauthn";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { ORG_DELETE_FRESH_SIGN_IN_MS } from "@/lib/managed/org-delete-policy";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export const ORG_DELETE_REQUESTED_MESSAGE = "Deletion requested" as const;

export type OrgDeleteResult =
  | {
      readonly ok: true;
      readonly status: "deletion_requested";
      readonly message: typeof ORG_DELETE_REQUESTED_MESSAGE;
      readonly source: "live";
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 500;
      readonly error: string;
    };

function isFreshSignIn(session: ManagedSession, nowMs = Date.now()): boolean {
  if (session.mode === "mock") {
    // Mock / desktop fixture: allow delete so Settings UI stays exercisable locally.
    return true;
  }
  const authSec = accessTokenAuthTimeSec(session.accessToken);
  if (authSec == null) return false;
  return nowMs - authSec * 1000 <= ORG_DELETE_FRESH_SIGN_IN_MS;
}

/**
 * Records an org-deletion *request* (marker + audit). Does not erase data.
 *
 * `webauthnAssertionVerified` must be set only after server-side WebAuthn
 * assertion verification. Never derive it from client `pinVerified`.
 */
export const deleteManagedOrgEffect = (input: {
  readonly session: ManagedSession;
  /**
   * Server-side only: true after a successful WebAuthn assertion verify.
   * Client `pinVerified` / `undefined` must never set this — fail closed.
   */
  readonly webauthnAssertionVerified?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<OrgDeleteResult> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const actor = input.session.displayName || input.session.email;

    if (!isFreshSignIn(input.session)) {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor,
        action: "org.delete",
        outcome: "Asked to sign in again before the key prompt",
        tone: "warn",
      });
      return {
        ok: false as const,
        status: 401 as const,
        error: "sign in again before deleting the org",
      };
    }

    // Fail closed: only an explicit successful server-side WebAuthn assertion
    // unlocks delete. Client booleans (including undefined / true) are not proof.
    if (input.webauthnAssertionVerified !== true) {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor,
        action: "org.delete",
        outcome: "Security key required",
        tone: "danger",
      });
      return {
        ok: false as const,
        status: 403 as const,
        error: "security key required",
      };
    }

    const markerExit = yield* Effect.exit(
      resolveManagedStorePathEffect({
        orgId: input.session.orgId,
        segments: ["Dashboard", "org-deletion-requested.json"],
        env,
      })
    );
    if (markerExit._tag !== "Success") {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor,
        action: "org.delete",
        outcome: "Deletion request failed — could not resolve marker path",
        tone: "danger",
      });
      return {
        ok: false as const,
        status: 500 as const,
        error: "could not record deletion request",
      };
    }

    const markerPath = markerExit.value;
    const writeExit = yield* Effect.exit(
      Effect.tryPromise({
        try: async () => {
          await mkdir(dirname(markerPath), { recursive: true });
          await writeFile(
            markerPath,
            `${JSON.stringify(
              {
                version: 1,
                status: "deletion_requested",
                orgId: input.session.orgId,
                requestedAt: new Date().toISOString(),
                requestedBy: input.session.userId,
              },
              null,
              2
            )}\n`,
            "utf8"
          );
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      })
    );
    if (writeExit._tag !== "Success") {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor,
        action: "org.delete",
        outcome: "Deletion request failed — marker write error",
        tone: "danger",
      });
      return {
        ok: false as const,
        status: 500 as const,
        error: "could not record deletion request",
      };
    }

    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor,
      action: "org.delete",
      outcome: ORG_DELETE_REQUESTED_MESSAGE,
      tone: "danger",
    });

    return {
      ok: true as const,
      status: "deletion_requested" as const,
      message: ORG_DELETE_REQUESTED_MESSAGE,
      source: "live" as const,
    };
  });
