import { Effect } from "effect";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { e2eEnabled } from "@/lib/managed/e2e/world";
import { buildOrgDataExportZipEffect, OrgExportError } from "@/lib/managed/live/org-export";
import { enforceManagedRateLimit } from "@/lib/managed/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function json(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

/**
 * Billing-admin org data export (Settings → Data & privacy).
 * Zip of contained org home with secrets redacted, plus key metadata and audit view.
 */
export async function GET(req: Request) {
  if (e2eEnabled()) {
    return json(
      {
        error:
          "Org data export is not available in the e2e harness — use a managed console session",
        code: "e2e_unsupported",
      },
      { status: 501 }
    );
  }

  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = enforceManagedRateLimit({
    req,
    route: "org-export",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  try {
    const exit = await Effect.runPromiseExit(
      buildOrgDataExportZipEffect({ session: auth.session })
    );
    if (exit._tag === "Failure") {
      const failure = extractOrgExportError(exit);
      if (failure.status >= 500) {
        captureManagedServerError(new Error(failure.message), {
          route: "/org/export",
          method: "GET",
          orgId: auth.session.orgId,
          detail: failure.code,
        });
      }
      return json({ error: failure.message, code: failure.code }, { status: failure.status });
    }

    const value = exit.value;
    return new Response(Buffer.from(value.bytes), {
      status: 200,
      headers: {
        "content-type": value.contentType,
        "content-disposition": `attachment; filename="${value.filename}"`,
        "cache-control": "no-store",
        "x-clawql-export-files": String(value.fileCount),
        "x-clawql-export-redacted-fields": String(value.redactedFieldCount),
      },
    });
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/org/export",
      method: "GET",
      orgId: auth.session.orgId,
    });
    return json({ error: "Export failed", code: "export_failed" }, { status: 500 });
  }
}

function extractOrgExportError(exit: { readonly _tag: "Failure"; readonly cause: unknown }): {
  message: string;
  status: number;
  code: string;
} {
  const walk = (c: unknown): OrgExportError | null => {
    if (c instanceof OrgExportError) return c;
    if (c && typeof c === "object") {
      if ("error" in c) return walk((c as { error: unknown }).error);
      if ("_tag" in c && (c as { _tag: string })._tag === "Fail" && "error" in c) {
        return walk((c as { error: unknown }).error);
      }
      if ("failures" in c && Array.isArray((c as { failures: unknown[] }).failures)) {
        for (const f of (c as { failures: unknown[] }).failures) {
          const hit = walk(f);
          if (hit) return hit;
          if (f && typeof f === "object" && "error" in f) {
            const nested = walk((f as { error: unknown }).error);
            if (nested) return nested;
          }
        }
      }
    }
    return null;
  };
  const err = walk(exit.cause);
  if (err) return { message: err.message, status: err.status, code: err.code };
  const message = effectExitFailureMessage(exit, "Export failed") || "Export failed";
  if (/sign in again/i.test(message) || /reauthentication_required/i.test(message)) {
    return { message, status: 401, code: "reauthentication_required" };
  }
  return {
    message,
    status: 500,
    code: "export_failed",
  };
}
