import { Effect, Exit } from "effect";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { e2eEnabled } from "@/lib/managed/e2e/world";
import { AUDIT_EXPORT_PARTS_HEADER } from "@/lib/managed/live/audit-export-copy";
import {
  AuditExportError,
  buildOrgAuditExportEffect,
} from "@/lib/managed/live/audit-export";
import { refuseCrossOrgRequestParam } from "@/lib/managed/org-scope";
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
 * Billing-admin verifiable audit chain export (`GET /org/audit/export`, T35-5).
 * Enforces billing-admin + fresh sign-in (5 min) + rate limit + audit event.
 * Default returns `application/zip` containing `manifest.json`,
 * `entries-decrypted.json`, `audit-chain.raw.jsonl`, and `verify-audit-chain.mjs`.
 * Pass `?format=json` to receive the bundle as JSON, and `?part=2` for the next part of a
 * long log. The number of parts is in the `x-audit-export-parts` header.
 */
export async function GET(req: Request) {
  if (e2eEnabled()) {
    return json(
      {
        error: "e2e_unsupported",
        detail:
          "Audit chain export is not available in the e2e harness — use a managed console session.",
        code: "e2e_unsupported",
      },
      { status: 501, headers: NO_STORE },
    );
  }

  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return withNoStore(auth.response);

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "audit",
  });
  if (crossOrg) return withNoStore(crossOrg);

  const url = new URL(req.url);
  const part = Number(url.searchParams.get("part") ?? "1");
  if (!Number.isSafeInteger(part) || part < 1) {
    return json(
      { error: "invalid_part", detail: "part must be 1 or higher", code: "invalid_part" },
      { status: 400, headers: NO_STORE },
    );
  }

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: part === 1 ? "audit-export" : "audit-export-part",
    userId: auth.session.userId,
  });
  if (limited) return withNoStore(limited);

  const wantJson = url.searchParams.get("format")?.trim().toLowerCase() === "json";

  const exit = await Effect.runPromiseExit(
    buildOrgAuditExportEffect({ session: auth.session, part }),
  );
  if (Exit.isFailure(exit)) {
    const failure = firstEffectFailureError(exit.cause);
    if (failure instanceof AuditExportError) {
      return json(
        {
          error: failure.code,
          detail: failure.message,
          code: failure.code,
        },
        { status: failure.status, headers: NO_STORE },
      );
    }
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

  const result = exit.value;
  const parts = String(result.payload.manifest.part.of);
  if (wantJson) {
    return json(result.payload, {
      status: 200,
      headers: { ...NO_STORE, [AUDIT_EXPORT_PARTS_HEADER]: parts },
    });
  }

  return new Response(Buffer.from(result.bytes), {
    status: 200,
    headers: {
      "content-type": result.contentType,
      "content-disposition": `attachment; filename="${result.filename}"`,
      "cache-control": "no-store",
      [AUDIT_EXPORT_PARTS_HEADER]: parts,
    },
  });
}
