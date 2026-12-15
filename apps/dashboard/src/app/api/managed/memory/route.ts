import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import {
  eraseManagedMemorySubjectEffect,
  getManagedMemoryEffect,
  listManagedMemoryEffect,
  listManagedMemoryUploadsEffect,
} from "@/lib/managed/live/memory";
import {
  getMemoryConsoleUploadMaxBytes,
  uploadManagedMemoryFileEffect,
} from "@/lib/managed/live/memory-upload";

import { requireManagedOrgSession } from "@/lib/api-auth";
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

  const url = new URL(req.url);
  const view = url.searchParams.get("view")?.trim();
  if (view === "uploads") {
    const uploads = await Effect.runPromise(
      listManagedMemoryUploadsEffect({ orgId: auth.session.orgId }),
    );
    return NextResponse.json(uploads);
  }

  const id = url.searchParams.get("id")?.trim();
  if (id) {
    const result = await Effect.runPromise(
      getManagedMemoryEffect(id, { orgId: auth.session.orgId }),
    );
    if (!result.result) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  }

  const query = url.searchParams.get("q") ?? undefined;
  const kind = url.searchParams.get("kind") ?? undefined;
  const listed = await Effect.runPromise(
    listManagedMemoryEffect({ query, kind, orgId: auth.session.orgId }),
  );
  return NextResponse.json(listed);
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const contentType = req.headers.get("content-type") ?? "";

  // Multipart console upload (PDF / Markdown / text).
  if (contentType.toLowerCase().includes("multipart/form-data")) {
    try {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ error: "file_required" }, { status: 400 });
      }
      const maxBytes = getMemoryConsoleUploadMaxBytes();
      if (file.size > maxBytes) {
        return NextResponse.json(
          { error: "file_too_large", maxBytes },
          { status: 413 },
        );
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: auth.session,
          filename: file.name || "upload.txt",
          bytes,
          contentType: file.type || null,
        }),
      );
      return NextResponse.json(result);
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const status =
        msg === "file_too_large"
          ? 413
          : msg === "type_not_allowed" || msg === "empty_file" || msg === "empty_content"
            ? 400
            : 400;
      return NextResponse.json({ error: msg }, { status });
    }
  }

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    subject?: string;
    acceptIrreversible?: boolean;
    acceptAuditKept?: boolean;
  };

  if (body.action === "upload") {
    return NextResponse.json(
      { error: "use_multipart", detail: "POST multipart/form-data with field file" },
      { status: 400 },
    );
  }

  if (body.action !== "erase") {
    return NextResponse.json({ error: "unsupported_action" }, { status: 400 });
  }

  try {
    const result = await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: body.subject ?? "",
        acceptIrreversible: Boolean(body.acceptIrreversible),
        acceptAuditKept: Boolean(body.acceptAuditKept),
        orgId: auth.session.orgId,
        actor: auth.session.displayName || auth.session.email,
      }),
    );
    return NextResponse.json(result);
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    const reason = msg.includes("acceptance_required")
      ? "acceptance_required"
      : msg.includes("subject")
        ? "subject_required"
        : "erase_failed";
    return NextResponse.json({ error: reason, detail: msg }, { status: 400 });
  }
}
