import { IdentityStoreService } from "clawql-auth";
import { AccountDeletionService } from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { Effect } from "effect";

import { extractAccessToken, requireManagedOrgSession } from "@/lib/api-auth";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Account erasure. Sole admin with teammates is refused with transfer instructions. */
export async function POST(req: Request) {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "account-delete",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const accessToken = extractAccessToken(req) ?? auth.session.accessToken;
  if (!accessToken?.trim()) {
    return Response.json({ error: "sign in again before deleting the account" }, { status: 401 });
  }

  try {
    const body = (await req.json().catch(() => ({}))) as {
      confirmSoleOrgDeletion?: boolean;
    };
    const result = await runPaymentsEffect(
      Effect.gen(function* () {
        const identities = yield* IdentityStoreService;
        const user = yield* identities.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: auth.session.userId,
          email: auth.session.email,
        });
        const svc = yield* AccountDeletionService;
        return yield* svc.deleteAccount({
          clawqlUserId: user.userId,
          requireSoleOrgConfirmation: body.confirmSoleOrgDeletion !== true,
          env: process.env,
        });
      }),
      process.env
    );
    return Response.json({ ok: true, result });
  } catch (cause) {
    const errObj =
      cause && typeof cause === "object"
        ? (cause as { reason?: unknown; code?: unknown; orgIds?: unknown })
        : null;
    const reason = typeof errObj?.reason === "string" ? errObj.reason : "";
    const code = typeof errObj?.code === "string" ? errObj.code : "";
    const orgIds = Array.isArray(errObj?.orgIds)
      ? errObj.orgIds.filter((id): id is string => typeof id === "string")
      : undefined;
    const message =
      reason || (cause instanceof Error ? cause.message : "") || "Account delete failed";
    if (code === "sole_member_company_confirmation_required") {
      return Response.json(
        {
          error: message,
          code: "sole_member_company_confirmation_required",
          ...(orgIds ? { orgIds } : {}),
        },
        { status: 409 }
      );
    }
    if (
      code === "sole_billing_admin" ||
      /transfer billing admin|promote another billing admin|delete the organization first/i.test(
        message
      )
    ) {
      return Response.json(
        {
          error: message,
          code: "sole_billing_admin",
          ...(orgIds ? { orgIds } : {}),
        },
        { status: 409 }
      );
    }
    captureManagedServerError(cause, {
      route: "/account/delete",
      method: "POST",
      orgId: auth.session.orgId,
    });
    return Response.json({ error: message }, { status: 500 });
  }
}
