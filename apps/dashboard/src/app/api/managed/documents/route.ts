/**
 * T44 — Managed Documents API route (`/api/managed/documents`).
 *
 * - GET:    Paginated, searchable org documents list (handles 10,000+ docs, enforces T43/T24).
 * - POST:   Multi-file / folder upload (up to 50 MB per file) into the durable background queue.
 * - DELETE: Removes original, scan page pictures, vault note + index (preserving T32 tombstones),
 *           upload record, and job record.
 */
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  enqueueDocumentConversionJobEffect,
  sanitizeDocumentJobForApi,
  scheduleDocumentJobDrain,
  type DocumentConversionJob,
} from "@/lib/managed/live/document-jobs";
import {
  deleteManagedDocumentEffect,
  listManagedDocumentsEffect,
} from "@/lib/managed/live/documents";
import { documentUploadRefusalMessage } from "@/lib/managed/document-upload-types";
import { getMemoryConsoleUploadMaxBytes } from "@/lib/managed/live/memory-upload";
import { refuseCrossOrgRequestParam } from "@/lib/managed/org-scope";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function guard() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

export async function GET(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "documents",
  });
  if (crossOrg) return crossOrg;

  const url = new URL(req.url);
  const query = url.searchParams.get("q") ?? undefined;
  const status = url.searchParams.get("status") ?? undefined;
  const offset = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);

  const listed = await Effect.runPromise(
    listManagedDocumentsEffect({
      orgId: auth.session.orgId,
      requesterUserId: auth.session.userId,
      query,
      status,
      offset: Number.isFinite(offset) ? offset : 0,
      limit: Number.isFinite(limit) ? limit : 50,
    })
  );
  return NextResponse.json(listed);
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "memory",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("multipart/form-data")) {
    return NextResponse.json({ error: "multipart_required" }, { status: 400 });
  }

  const maxBytes = getMemoryConsoleUploadMaxBytes();
  try {
    const form = await req.formData();
    type UploadedFormFile = {
      readonly name?: string;
      readonly type?: string;
      readonly size: number;
      arrayBuffer(): Promise<ArrayBuffer>;
    };
    const isUploadedFormFile = (v: unknown): v is UploadedFormFile =>
      typeof v === "object" &&
      v !== null &&
      "arrayBuffer" in v &&
      typeof (v as { arrayBuffer?: unknown }).arrayBuffer === "function" &&
      "size" in v &&
      typeof (v as { size?: unknown }).size === "number";
    const collected: UploadedFormFile[] = [];
    for (const entry of [...form.getAll("files"), ...form.getAll("file")]) {
      if (isUploadedFormFile(entry)) collected.push(entry);
    }
    if (collected.length === 0) {
      return NextResponse.json({ error: "file_required" }, { status: 400 });
    }

    const visibility =
      String(form.get("visibility") ?? "org").trim() === "private" ? "private" : "org";
    const localOnly =
      String(form.get("localOnly") ?? "").trim() === "1" ||
      String(form.get("localOnly") ?? "")
        .trim()
        .toLowerCase() === "true";

    const jobs: DocumentConversionJob[] = [];
    const rejected: Array<{ readonly filename: string; readonly error: string }> = [];

    for (const file of collected) {
      if (file.size > maxBytes) {
        rejected.push({
          filename: file.name || "upload",
          error: documentUploadRefusalMessage("file_too_large", maxBytes),
        });
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await Effect.runPromise(
        enqueueDocumentConversionJobEffect({
          session: auth.session,
          filename: file.name || "upload.txt",
          bytes,
          contentType: file.type || null,
          visibility,
          localOnly,
        }).pipe(Effect.result)
      );
      if (res._tag === "Success") {
        jobs.push(res.success);
      } else {
        rejected.push({
          filename: file.name || "upload",
          error: documentUploadRefusalMessage(
            res.failure instanceof Error ? res.failure.message : String(res.failure),
            maxBytes
          ),
        });
      }
    }

    if (jobs.length > 0) {
      scheduleDocumentJobDrain({ orgId: auth.session.orgId });
    }

    const status = jobs.length === 0 && rejected.length > 0 ? 400 : 202;
    return NextResponse.json(
      { ok: jobs.length > 0, jobs: jobs.map(sanitizeDocumentJobForApi), rejected, maxBytes },
      { status }
    );
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export async function DELETE(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "memory",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    id?: string;
    notePath?: string;
    jobId?: string;
  };
  if (!body.id && !body.notePath && !body.jobId) {
    return NextResponse.json({ error: "id, notePath, or jobId is required" }, { status: 400 });
  }

  try {
    const deleted = await Effect.runPromise(
      deleteManagedDocumentEffect({
        session: auth.session,
        id: body.id ?? null,
        notePath: body.notePath ?? null,
        jobId: body.jobId ?? null,
      })
    );
    return NextResponse.json(deleted);
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    const status =
      msg.includes("erase_forbidden") ||
      msg.includes("not_authorized") ||
      msg.includes("not_billing_admin")
        ? 403
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
