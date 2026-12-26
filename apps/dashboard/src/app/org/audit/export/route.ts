import { Effect } from "effect";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { e2eEnabled } from "@/lib/managed/e2e/world";
import {
  AuditExportError,
  refuseAuditExportEffect,
} from "@/lib/managed/live/audit-export";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

function json(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("cache-control", "no-store");
  return Response.json(body, { ...init, headers });
}

function withNoStore(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  return new Response(res.body, { status: res.status, headers });
}

/**
 * Billing-admin audit chain export (Audit → Export).
 * Not shipped: always 501 with honest copy — never a fake download.
 */
export async function GET(req: Request) {
  if (e2eEnabled()) {
    return json(
      {
        error: "coming_soon",
        detail:
          "Audit chain export is not available in the e2e harness — use a managed console session when it ships",
        code: "e2e_unsupported",
      },
      { status: 501, headers: NO_STORE },
    );
  }

  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return withNoStore(auth.response);

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "audit-export",
    userId: auth.session.userId,
  });
  if (limited) return withNoStore(limited);

  try {
    const failure = await Effect.runPromise(refuseAuditExportEffect().pipe(Effect.flip));
    if (!(failure instanceof AuditExportError)) {
      captureManagedServerError(failure, {
        route: "/org/audit/export",
        method: "GET",
        orgId: auth.session.orgId,
      });
      return json(
        { error: "export_failed", detail: "Audit export failed", code: "export_failed" },
        { status: 500, headers: NO_STORE },
      );
    }
    return json(
      {
        error: failure.code,
        detail: failure.message,
        code: failure.code,
      },
      { status: failure.status, headers: NO_STORE },
    );
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/org/audit/export",
      method: "GET",
      orgId: auth.session.orgId,
    });
    return json(
      { error: "export_failed", detail: "Audit export failed", code: "export_failed" },
      { status: 500, headers: NO_STORE },
    );
  }
}
