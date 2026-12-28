import { Effect } from "effect";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { e2eEnabled } from "@/lib/managed/e2e/world";
import {
  getOrgExportJobEffect,
  openOrgExportDownloadEffect,
} from "@/lib/managed/live/org-export";
import { refuseCrossOrgRequestParam } from "@/lib/managed/org-scope";

import {
  extractOrgExportError,
  jsonNoStore,
  serializeExportJobForApi,
  streamExportDownloadResponse,
  withNoStore,
} from "../export-route-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = {
  readonly params: Promise<{ readonly exportId: string }>;
};

/**
 * Poll status or stream a 24-hour export archive download (`?download=1`).
 * Enforces org isolation, requester ownership (`403`), expiry (`410`), and fresh sign-in (`401` on download).
 */
export async function GET(req: Request, context: RouteContext) {
  if (e2eEnabled()) {
    return jsonNoStore(
      {
        error:
          "Org data export is not available in the e2e harness — use a managed console session",
        code: "e2e_unsupported",
      },
      { status: 501 }
    );
  }

  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return withNoStore(auth.response);

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "export",
  });
  if (crossOrg) return withNoStore(crossOrg);

  const resolvedParams = await Promise.resolve(context.params);
  const exportId = resolvedParams.exportId?.trim() ?? "";

  const url = new URL(req.url);
  const wantsDownload =
    url.searchParams.get("download") === "1" ||
    url.searchParams.get("download") === "true" ||
    (req.headers.get("accept") ?? "").includes("application/zip");

  try {
    if (wantsDownload) {
      const exit = await Effect.runPromiseExit(
        openOrgExportDownloadEffect({
          session: auth.session,
          exportId,
        })
      );
      if (exit._tag === "Failure") {
        const failure = extractOrgExportError(exit);
        if (failure.status >= 500) {
          captureManagedServerError(new Error(failure.message), {
            route: "/org/export/[exportId]",
            method: "GET",
            orgId: auth.session.orgId,
            detail: failure.code,
          });
        }
        return jsonNoStore(
          { error: failure.message, code: failure.code },
          { status: failure.status }
        );
      }
      return streamExportDownloadResponse(exit.value);
    }

    const exit = await Effect.runPromiseExit(
      getOrgExportJobEffect({
        session: auth.session,
        exportId,
      })
    );
    if (exit._tag === "Failure") {
      const failure = extractOrgExportError(exit);
      if (failure.status >= 500) {
        captureManagedServerError(new Error(failure.message), {
          route: "/org/export/[exportId]",
          method: "GET",
          orgId: auth.session.orgId,
          detail: failure.code,
        });
      }
      return jsonNoStore({ error: failure.message, code: failure.code }, { status: failure.status });
    }

    return jsonNoStore(serializeExportJobForApi(exit.value));
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/org/export/[exportId]",
      method: "GET",
      orgId: auth.session.orgId,
    });
    return jsonNoStore({ error: "Export failed", code: "export_failed" }, { status: 500 });
  }
}
