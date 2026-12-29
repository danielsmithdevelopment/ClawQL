/**
 * T44 step 2 — Background document conversion job status, cancel, and retry API.
 */
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  cancelDocumentJobEffect,
  readDocumentJobsEffect,
  retryDocumentJobEffect,
  sanitizeDocumentJobForApi,
  scheduleDocumentJobDrain,
} from "@/lib/managed/live/document-jobs";
import { readManagedMemoryUploadRecordsEffect } from "@/lib/managed/live/memory-upload";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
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

  const jobs = await Effect.runPromise(readDocumentJobsEffect({ orgId: auth.session.orgId })).catch(
    () => []
  );

  const uploads = await Effect.runPromise(
    readManagedMemoryUploadRecordsEffect({ orgId: auth.session.orgId })
  );
  const uploadByNote = new Map(uploads.map((u) => [u.notePath, u]));
  // Once a job has produced a document, the document's current setting is the one that counts.
  const visible = jobs
    .filter((j) => {
      const upload = j.notePath ? uploadByNote.get(j.notePath) : undefined;
      const visibility = upload?.visibility ?? j.visibility;
      const owner = upload?.uploaderUserId ?? j.uploaderUserId;
      return visibility !== "private" || owner === auth.session.userId;
    })
    .map(sanitizeDocumentJobForApi);
  return NextResponse.json({ jobs: visible, source: "live" });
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

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    jobId?: string;
  };

  const isAdmin = await Effect.runPromise(
    assertSessionBillingAdminEffect({
      orgId: auth.session.orgId,
      session: auth.session,
    }).pipe(
      Effect.map(() => true),
      Effect.catch(() => Effect.succeed(false))
    )
  );

  if (body.action === "cancel" && body.jobId?.trim()) {
    const job = await Effect.runPromise(
      cancelDocumentJobEffect({
        orgId: auth.session.orgId,
        jobId: body.jobId.trim(),
        requesterUserId: auth.session.userId,
        isAdmin,
      })
    );
    if (!job) return NextResponse.json({ error: "job_not_found" }, { status: 404 });
    return NextResponse.json({ ok: true, job: sanitizeDocumentJobForApi(job) });
  }

  if (body.action === "retry" && body.jobId?.trim()) {
    const job = await Effect.runPromise(
      retryDocumentJobEffect({
        orgId: auth.session.orgId,
        jobId: body.jobId.trim(),
        requesterUserId: auth.session.userId,
        isAdmin,
      })
    );
    if (!job) return NextResponse.json({ error: "job_not_retryable" }, { status: 404 });
    scheduleDocumentJobDrain({ orgId: auth.session.orgId });
    return NextResponse.json({ ok: true, job: sanitizeDocumentJobForApi(job) });
  }

  if (body.action === "retry_all") {
    const jobs = await Effect.runPromise(readDocumentJobsEffect({ orgId: auth.session.orgId }));
    const retried = [];
    for (const j of jobs) {
      if (j.status !== "failed" || !j.stagingRelPath) continue;
      if (
        j.visibility === "private"
          ? j.uploaderUserId !== auth.session.userId
          : !isAdmin && j.uploaderUserId !== auth.session.userId
      ) {
        continue;
      }
      const next = await Effect.runPromise(
        retryDocumentJobEffect({
          orgId: auth.session.orgId,
          jobId: j.id,
          requesterUserId: auth.session.userId,
          isAdmin,
        })
      );
      if (next) retried.push(sanitizeDocumentJobForApi(next));
    }
    if (retried.length > 0) {
      scheduleDocumentJobDrain({ orgId: auth.session.orgId });
    }
    return NextResponse.json({ ok: true, retriedCount: retried.length, jobs: retried });
  }

  return NextResponse.json({ error: "invalid_action" }, { status: 400 });
}
