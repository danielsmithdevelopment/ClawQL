import { Effect } from "effect";

import { requireManagedOrgSession, sessionIsAdmin } from "@/lib/api-auth";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { e2eEnabled } from "@/lib/managed/e2e/world";
import {
  getOrgExportJobEffect,
  listOrgExportJobsForUserEffect,
  openOrgExportDownloadEffect,
  OrgExportError,
  parseOrgExportScope,
  startOrgExportJobEffect,
  type OrgExportScope,
} from "@/lib/managed/live/org-export";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";
import { refuseCrossOrgRequestParam } from "@/lib/managed/org-scope";

import {
  extractOrgExportError,
  jsonNoStore,
  streamExportDownloadResponse,
  serializeExportJobForApi,
  withNoStore,
} from "./export-route-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function e2eUnsupported(): Response {
  return jsonNoStore(
    {
      error:
        "Org data export is not available in the e2e harness — use a managed console session",
      code: "e2e_unsupported",
    },
    { status: 501 }
  );
}

/**
 * Start a background streamed data export job.
 * - `scope: "org"` (default): Org admins only; excludes other members' private items and reports counts.
 * - `scope: "self"`: Any active org member; exports their own private items + readable shared org items.
 */
export async function POST(req: Request) {
  if (e2eEnabled()) return e2eUnsupported();

  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return withNoStore(auth.response);

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "export",
  });
  if (crossOrg) return withNoStore(crossOrg);

  let scope: OrgExportScope = "org";
  try {
    const url = new URL(req.url);
    const queryScope = url.searchParams.get("scope");
    let bodyScope: unknown;
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const parsed = (await req.json().catch(() => ({}))) as { scope?: unknown };
      bodyScope = parsed?.scope;
    }
    scope = parseOrgExportScope(bodyScope ?? queryScope ?? "org");
  } catch (err) {
    const msg = err instanceof OrgExportError ? err.message : "Invalid export scope";
    const code = err instanceof OrgExportError ? err.code : "invalid_scope";
    return jsonNoStore({ error: msg, code }, { status: 400 });
  }

  if (scope === "org" && !sessionIsAdmin(auth.session)) {
    return jsonNoStore(
      {
        error:
          "Org admin role required for full organization export — use scope=self to export your own data",
        code: "admin_required",
      },
      { status: 403 }
    );
  }

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "org-export",
    userId: auth.session.userId,
  });
  if (limited) return withNoStore(limited);

  try {
    const exit = await Effect.runPromiseExit(
      startOrgExportJobEffect({
        session: auth.session,
        scope,
        runInBackground: true,
      })
    );
    if (exit._tag === "Failure") {
      const failure = extractOrgExportError(exit);
      if (failure.status >= 500) {
        captureManagedServerError(new Error(failure.message), {
          route: "/org/export",
          method: "POST",
          orgId: auth.session.orgId,
          detail: failure.code,
        });
      }
      return jsonNoStore({ error: failure.message, code: failure.code }, { status: failure.status });
    }

    return jsonNoStore(serializeExportJobForApi(exit.value), { status: 202 });
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/org/export",
      method: "POST",
      orgId: auth.session.orgId,
    });
    return jsonNoStore({ error: "Export failed", code: "export_failed" }, { status: 500 });
  }
}

/**
 * Org / member data export GET endpoint:
 * - `?list=1` / `?mode=jobs`: list caller's active export jobs.
 * - `?exportId=<id>` (optional `&download=1`): status or 24-hour streamed download for that job.
 * - Direct `GET /org/export` or `GET /org/export?scope=self`: backwards-compatible streamed zip download.
 */
export async function GET(req: Request) {
  if (e2eEnabled()) return e2eUnsupported();

  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return withNoStore(auth.response);

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "export",
  });
  if (crossOrg) return withNoStore(crossOrg);

  const url = new URL(req.url);
  const mode = url.searchParams.get("mode");
  const listParam = url.searchParams.get("list");
  if (mode === "jobs" || listParam === "1" || listParam === "true") {
    const exit = await Effect.runPromiseExit(
      listOrgExportJobsForUserEffect({ session: auth.session })
    );
    if (exit._tag === "Failure") {
      const failure = extractOrgExportError(exit);
      return jsonNoStore({ error: failure.message, code: failure.code }, { status: failure.status });
    }
    return jsonNoStore({
      exports: exit.value.map(serializeExportJobForApi),
    });
  }

  const exportId = url.searchParams.get("exportId")?.trim();
  if (exportId) {
    const wantsDownload =
      url.searchParams.get("download") === "1" ||
      url.searchParams.get("download") === "true" ||
      (req.headers.get("accept") ?? "").includes("application/zip");
    if (wantsDownload) {
      const exit = await Effect.runPromiseExit(
        openOrgExportDownloadEffect({ session: auth.session, exportId })
      );
      if (exit._tag === "Failure") {
        const failure = extractOrgExportError(exit);
        return jsonNoStore(
          { error: failure.message, code: failure.code },
          { status: failure.status }
        );
      }
      return streamExportDownloadResponse(exit.value);
    }
    const exit = await Effect.runPromiseExit(
      getOrgExportJobEffect({ session: auth.session, exportId })
    );
    if (exit._tag === "Failure") {
      const failure = extractOrgExportError(exit);
      return jsonNoStore({ error: failure.message, code: failure.code }, { status: failure.status });
    }
    return jsonNoStore(serializeExportJobForApi(exit.value));
  }

  let scope: OrgExportScope = "org";
  try {
    scope = parseOrgExportScope(url.searchParams.get("scope") ?? "org");
  } catch (err) {
    const msg = err instanceof OrgExportError ? err.message : "Invalid export scope";
    const code = err instanceof OrgExportError ? err.code : "invalid_scope";
    return jsonNoStore({ error: msg, code }, { status: 400 });
  }

  if (scope === "org" && !sessionIsAdmin(auth.session)) {
    return jsonNoStore(
      {
        error:
          "Org admin role required for full organization export — use scope=self to export your own data",
        code: "admin_required",
      },
      { status: 403 }
    );
  }

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "org-export",
    userId: auth.session.userId,
  });
  if (limited) return withNoStore(limited);

  try {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const job = yield* startOrgExportJobEffect({
          session: auth.session,
          scope,
          runInBackground: false,
        });
        return yield* openOrgExportDownloadEffect({
          session: auth.session,
          exportId: job.exportId,
        });
      })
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
      return jsonNoStore({ error: failure.message, code: failure.code }, { status: failure.status });
    }

    return streamExportDownloadResponse(exit.value);
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/org/export",
      method: "GET",
      orgId: auth.session.orgId,
    });
    return jsonNoStore({ error: "Export failed", code: "export_failed" }, { status: 500 });
  }
}
