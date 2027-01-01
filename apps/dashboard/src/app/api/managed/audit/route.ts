import { Effect } from "effect";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { AUDIT_PAGE_TOOL_ENTRIES } from "@/lib/managed/live/audit-export-copy";
import {
  listManagedAuditEffect,
  verifyManagedAuditNowEffect,
} from "@/lib/managed/live/audit";
import { refuseCrossOrgRequestParam } from "@/lib/managed/org-scope";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

function json(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("cache-control", "no-store");
  return Response.json(body, { ...init, headers });
}

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "audit",
  });
  if (crossOrg) return crossOrg;

  const result = await Effect.runPromise(
    listManagedAuditEffect({
      orgId: auth.session.orgId,
      requesterUserId: auth.session.userId,
      maxToolEntries: AUDIT_PAGE_TOOL_ENTRIES,
    }),
  );
  return json(result);
}

/**
 * POST Verify chain now — rate-limited real hash-chain check.
 * Body: `{ "action": "verify_chain" }` (action required for forward-compat).
 */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "audit-verify",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as { action?: string; orgId?: unknown };
  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "audit",
    bodyOrgId: body.orgId,
  });
  if (crossOrg) return crossOrg;
  if (body.action !== "verify_chain") {
    return json(
      { error: 'action must be "verify_chain"', code: "invalid_action" },
      { status: 400, headers: NO_STORE },
    );
  }

  const result = await Effect.runPromise(
    verifyManagedAuditNowEffect({ orgId: auth.session.orgId }),
  );
  return json(result);
}
