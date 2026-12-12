/**
 * Production org delete (fresh sign-in gate + admin). No CLAWQL_E2E_HARNESS.
 * Archives a deletion marker under org-scoped $CLAWQL_HOME and writes audit.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { accessTokenAuthTimeSec } from "@/lib/managed/approve-webauthn";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { ORG_DELETE_FRESH_SIGN_IN_MS } from "@/lib/managed/org-delete-policy";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type OrgDeleteResult =
  | {
      readonly ok: true;
      readonly deletionCertificate: string;
      readonly source: "live";
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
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

export const deleteManagedOrgEffect = (input: {
  readonly session: ManagedSession;
  readonly pinVerified?: boolean;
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

    if (input.pinVerified === false) {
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

    const certificate = `cert_${createHash("sha256")
      .update(`${input.session.orgId}:${randomBytes(16).toString("hex")}`)
      .digest("hex")
      .slice(0, 24)}`;

    const markerExit = yield* Effect.exit(
      resolveManagedStorePathEffect({
        orgId: input.session.orgId,
        segments: ["Dashboard", "org-deleted.json"],
        env,
      }),
    );
    if (markerExit._tag === "Success") {
      const markerPath = markerExit.value;
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dirname(markerPath), { recursive: true });
          await writeFile(
            markerPath,
            `${JSON.stringify(
              {
                version: 1,
                orgId: input.session.orgId,
                deletedAt: new Date().toISOString(),
                deletedBy: input.session.userId,
                deletionCertificate: certificate,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
        },
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.void));
    }

    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor,
      action: "org.delete",
      outcome: "Deletion complete",
      tone: "danger",
    });

    return {
      ok: true as const,
      deletionCertificate: certificate,
      source: "live" as const,
    };
  });
