import { Readable } from "node:stream";

import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  createOrgExportDecryptStream,
  OrgExportError,
  type OrgExportDownloadHandle,
  type OrgExportJob,
} from "@/lib/managed/live/org-export";

export const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export function jsonNoStore(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("cache-control", "no-store");
  return Response.json(body, { ...init, headers });
}

export function withNoStore(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  return new Response(res.body, { status: res.status, headers });
}

export function serializeExportJobForApi(job: OrgExportJob): Record<string, unknown> {
  return {
    exportId: job.exportId,
    orgId: job.orgId,
    orgName: job.orgName,
    scope: job.scope,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.lastHeartbeatAt ? { lastHeartbeatAt: job.lastHeartbeatAt } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    expiresAt: job.expiresAt,
    filename: job.filename,
    ...(typeof job.sizeBytes === "number" ? { sizeBytes: job.sizeBytes } : {}),
    ...(job.report ? { report: job.report } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.errorCode ? { errorCode: job.errorCode } : {}),
    statusUrl: `/org/export/${encodeURIComponent(job.exportId)}`,
    downloadUrl: `/org/export/${encodeURIComponent(job.exportId)}?download=1`,
  };
}

/** Stream-decrypt the at-rest AES-256-GCM `.zip.enc` archive on the fly into the HTTP response. */
export function streamExportDownloadResponse(handle: OrgExportDownloadHandle): Response {
  const decryptedStream = createOrgExportDecryptStream(handle);
  const webStream = Readable.toWeb(decryptedStream) as unknown as ReadableStream<Uint8Array>;
  const headers: Record<string, string> = {
    "content-type": handle.contentType,
    "content-disposition": `attachment; filename="${handle.filename}"`,
    "content-length": String(handle.sizeBytes),
    "cache-control": "no-store",
    "x-clawql-export-id": handle.job.exportId,
    "x-clawql-export-scope": handle.job.scope,
    "x-clawql-export-expires-at": handle.job.expiresAt,
  };
  if (handle.job.report) {
    headers["x-clawql-export-files"] = String(handle.job.report.includedCounts.totalEntries);
    headers["x-clawql-export-redacted-fields"] = String(handle.job.report.redactedFieldCount);
    headers["x-clawql-export-omitted-private-items"] = String(
      handle.job.report.omittedOtherMembersPrivateItems.total
    );
  }
  return new Response(webStream, { status: 200, headers });
}

export function extractOrgExportError(exit: { readonly _tag: "Failure"; readonly cause: unknown }): {
  message: string;
  status: number;
  code: string;
} {
  const first = firstEffectFailureError(exit.cause);
  const err =
    first instanceof OrgExportError
      ? first
      : first &&
          typeof first === "object" &&
          (first as { name?: string }).name === "OrgExportError" &&
          typeof (first as { status?: unknown }).status === "number"
        ? (first as OrgExportError)
        : null;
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
