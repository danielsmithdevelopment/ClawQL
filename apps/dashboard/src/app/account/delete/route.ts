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
          env: process.env,
        });
      }),
      process.env
    );
    return Response.json({ ok: true, result });
  } catch (cause) {
    const reason =
      cause && typeof cause === "object" && "reason" in cause
        ? String((cause as { reason?: unknown }).reason ?? "")
        : "";
    const message =
      reason || (cause instanceof Error ? cause.message : "") || "Account delete failed";
    if (/transfer billing admin|delete the organization first/i.test(message)) {
      return Response.json({ error: message }, { status: 409 });
    }
    captureManagedServerError(cause, {
      route: "/account/delete",
      method: "POST",
      orgId: auth.session.orgId,
    });
    return Response.json({ error: message }, { status: 500 });
  }
}
