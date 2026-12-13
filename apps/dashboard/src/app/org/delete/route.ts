import { Effect } from "effect";

import {
  extractAccessToken,
  isE2eApprovalProof,
  isWebAuthnApprovalProof,
  requireManagedAdminSession,
  type ApprovalProofInput,
} from "@/lib/api-auth";
import {
  originFromRequest,
  rpIdFromRequest,
} from "@/lib/managed/approve-webauthn";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { e2eEnabled } from "@/lib/managed/e2e/world";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import {
  issueOrgDeleteChallengeEffect,
  OrgDeleteError,
  runOrgAccountDeletionEffect,
  verifyOrgDeleteAssertionEffect,
} from "@/lib/managed/live/org-delete";
import { enforceManagedRateLimit } from "@/lib/managed/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function json(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

/**
 * Org / account erasure.
 * - E2E harness: production-shaped world (KEY-09) via runWitnessHandler.
 * - Managed console: WebAuthn gate → clawql-payments account-deletion job.
 * Client `pinVerified` is ignored; assertion is verified server-side.
 */
export async function POST(req: Request) {
  if (e2eEnabled()) {
    const { postOrgDelete, runWitnessHandler } = await import("@/lib/managed/e2e/handlers");
    return runWitnessHandler(postOrgDelete, req);
  }

  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const limited = enforceManagedRateLimit({
    req,
    route: "org-delete",
    userId: session.userId,
  });
  if (limited) return limited;

  try {
    const body = (await req.json().catch(() => ({}))) as {
      action?: string;
      pinVerified?: boolean;
      approvalProof?: ApprovalProofInput;
      correlationId?: string;
    };

    const rpId = rpIdFromRequest(req);
    const origin = originFromRequest(req);

    if (body.action === "delete_challenge") {
      const exit = await Effect.runPromiseExit(
        issueOrgDeleteChallengeEffect({ session, rpId }),
      );
      if (exit._tag === "Failure") {
        const failure = extractOrgDeleteError(exit);
        return json(
          { error: failure.message, code: failure.code },
          { status: failure.status },
        );
      }
      return json({
        options: exit.value.options,
        challenge: exit.value.challenge,
      });
    }

    // Ignore client pinVerified entirely.
    void body.pinVerified;

    if (isE2eApprovalProof(body.approvalProof)) {
      // Never honor e2e_passkey outside the harness branch above.
      return json(
        { error: "Passkey required — request delete_challenge and submit a WebAuthn assertion" },
        { status: 403 },
      );
    }

    if (!isWebAuthnApprovalProof(body.approvalProof)) {
      return json(
        {
          error:
            "Passkey required — request delete_challenge and submit a WebAuthn assertion",
        },
        { status: 403 },
      );
    }

    const verifyExit = await Effect.runPromiseExit(
      verifyOrgDeleteAssertionEffect({
        session,
        response: body.approvalProof.response,
        rpId,
        origin,
      }),
    );
    if (verifyExit._tag === "Failure") {
      const failure = extractOrgDeleteError(verifyExit);
      return json(
        { error: failure.message, code: failure.code },
        { status: failure.status },
      );
    }

    const accessToken = extractAccessToken(req) ?? session.accessToken;
    if (!accessToken?.trim()) {
      return json(
        { error: "sign in again before deleting the org", code: "reauthentication_required" },
        { status: 401 },
      );
    }

    const deleteExit = await Effect.runPromiseExit(
      runOrgAccountDeletionEffect({
        session,
        accessToken,
        correlationId: body.correlationId,
      }),
    );
    if (deleteExit._tag === "Failure") {
      const failure = extractOrgDeleteError(deleteExit);
      if (failure.status >= 500) {
        captureManagedServerError(new Error(failure.message), {
          route: "/org/delete",
          method: "POST",
          orgId: session.orgId,
          detail: failure.code,
        });
      }
      return json(
        { error: failure.message, code: failure.code },
        { status: failure.status },
      );
    }

    const value = deleteExit.value;
    return json({
      ok: value.ok,
      jobId: value.jobId,
      status: value.status,
      deletionRef: value.deletionRef,
      deletionCertificate: value.deletionCertificate,
      steps: value.steps,
      resumable: value.resumable,
      message: value.message,
    });
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/org/delete",
      method: "POST",
      orgId: session.orgId,
    });
    return json({ error: "Delete failed", code: "delete_failed" }, { status: 500 });
  }
}

function extractOrgDeleteError(exit: {
  readonly _tag: "Failure";
  readonly cause: unknown;
}): { message: string; status: number; code: string } {
  const walk = (c: unknown): OrgDeleteError | null => {
    if (c instanceof OrgDeleteError) return c;
    if (c && typeof c === "object") {
      if ("error" in c) return walk((c as { error: unknown }).error);
      if ("_tag" in c && (c as { _tag: string })._tag === "Fail" && "error" in c) {
        return walk((c as { error: unknown }).error);
      }
      if ("failures" in c && Array.isArray((c as { failures: unknown[] }).failures)) {
        for (const f of (c as { failures: unknown[] }).failures) {
          const hit = walk(f);
          if (hit) return hit;
        }
      }
    }
    return null;
  };
  const err = walk(exit.cause);
  if (err) return { message: err.message, status: err.status, code: err.code };
  const fallback = effectExitFailureMessage(exit, "Delete failed");
  if (/sign in again/i.test(fallback)) {
    return { message: fallback, status: 401, code: "reauthentication_required" };
  }
  return { message: fallback || "Delete failed", status: 500, code: "delete_failed" };
}
