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
  isContentLengthOverUploadCap,
  setManagedMemoryUploadLocalOnlyEffect,
  uploadManagedMemoryFileEffect,
} from "@/lib/managed/live/memory-upload";
import { documentUploadRefusalMessage } from "@/lib/managed/document-upload-types";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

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
  if (view === "admin-private") {
    const { listAdminPrivateNotesEffect } = await import("@/lib/managed/live/memory-visibility");
    try {
      const listed = await Effect.runPromise(
        listAdminPrivateNotesEffect({ session: auth.session })
      );
      return NextResponse.json(listed);
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      return NextResponse.json(
        { error: msg },
        { status: msg.includes("not_billing_admin") ? 403 : 400 }
      );
    }
  }

  if (view === "uploads") {
    const uploads = await Effect.runPromise(
      listManagedMemoryUploadsEffect({
        orgId: auth.session.orgId,
        requesterUserId: auth.session.userId,
      })
    );
    return NextResponse.json(uploads);
  }

  const id = url.searchParams.get("id")?.trim();
  if (id) {
    const result = await Effect.runPromise(
      getManagedMemoryEffect(id, {
        orgId: auth.session.orgId,
        requesterUserId: auth.session.userId,
      })
    );
    if (!result.result) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  }

  const query = url.searchParams.get("q") ?? undefined;
  const kind = url.searchParams.get("kind") ?? undefined;
  const listed = await Effect.runPromise(
    listManagedMemoryEffect({
      query,
      kind,
      orgId: auth.session.orgId,
      requesterUserId: auth.session.userId,
    })
  );
  return NextResponse.json(listed);
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  // Same pattern as team / keys / connections mutating routes: session cookie
  // (SameSite) + per-route rate limit. Auth JSON CSRF helper is login-only.
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "memory",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const contentType = req.headers.get("content-type") ?? "";
  const maxBytes = getMemoryConsoleUploadMaxBytes();

  // Multipart console upload (PDF / Markdown / text).
  if (contentType.toLowerCase().includes("multipart/form-data")) {
    // Prefer early 413 from Content-Length before buffering the full body.
    if (isContentLengthOverUploadCap(req.headers.get("content-length"), maxBytes)) {
      return NextResponse.json(
        {
          error: "file_too_large",
          message: documentUploadRefusalMessage("file_too_large", maxBytes),
          maxBytes,
          code: "content_length_exceeded",
        },
        { status: 413 }
      );
    }
    try {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ error: "file_required" }, { status: 400 });
      }
      const visibilityRaw = String(form.get("visibility") ?? "org").trim();
      const visibility = visibilityRaw === "private" ? "private" : "org";
      if (file.size > maxBytes) {
        return NextResponse.json(
          {
            error: "file_too_large",
            message: documentUploadRefusalMessage("file_too_large", maxBytes),
            maxBytes,
          },
          { status: 413 }
        );
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session: auth.session,
          filename: file.name || "upload.txt",
          bytes,
          contentType: file.type || null,
          visibility,
        })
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
      return NextResponse.json(
        { error: msg, message: documentUploadRefusalMessage(msg, maxBytes) },
        { status }
      );
    }
  }

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    subject?: string;
    notePath?: string;
    localOnly?: boolean;
    acceptIrreversible?: boolean;
    acceptAuditKept?: boolean;
    path?: string;
    id?: string;
    visibility?: string;
  };

  if (body.action === "upload") {
    return NextResponse.json(
      { error: "use_multipart", detail: "POST multipart/form-data with field file" },
      { status: 400 }
    );
  }

  if (body.action === "set_upload_local_only") {
    const notePath = typeof body.notePath === "string" ? body.notePath.trim() : "";
    if (!notePath) {
      return NextResponse.json({ error: "notePath required" }, { status: 400 });
    }
    try {
      const result = await Effect.runPromise(
        setManagedMemoryUploadLocalOnlyEffect({
          session: auth.session,
          notePath,
          localOnly: Boolean(body.localOnly),
        })
      );
      return NextResponse.json(result);
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      return NextResponse.json({ error: msg }, { status: msg === "note_not_found" ? 404 : 400 });
    }
  }

  if (body.action === "set_visibility") {
    const path = (body.path ?? "").trim();
    const visibility =
      body.visibility === "private" ? "private" : body.visibility === "org" ? "org" : null;
    if (!path || !visibility) {
      return NextResponse.json({ error: "path_and_visibility_required" }, { status: 400 });
    }
    try {
      const { changeManagedNoteVisibilityEffect } =
        await import("@/lib/managed/live/memory-visibility");
      const result = await Effect.runPromise(
        changeManagedNoteVisibilityEffect({
          session: auth.session,
          path,
          visibility,
        })
      );
      return NextResponse.json(result);
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const status = msg.includes("not_found") ? 404 : 400;
      return NextResponse.json({ error: msg }, { status });
    }
  }

  if (body.action === "erase_private") {
    const id = (body.id ?? body.path ?? body.subject ?? "").trim();
    if (!id) {
      return NextResponse.json({ error: "id_required" }, { status: 400 });
    }
    try {
      const { eraseAdminPrivateNoteEffect } = await import("@/lib/managed/live/memory-visibility");
      const result = await Effect.runPromise(
        eraseAdminPrivateNoteEffect({ session: auth.session, id })
      );
      return NextResponse.json(result);
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      return NextResponse.json(
        { error: msg },
        { status: msg.includes("not_billing_admin") ? 403 : 400 }
      );
    }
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
        session: auth.session,
      })
    );
    return NextResponse.json(result);
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    if (msg.includes("erase_forbidden") || msg.includes("not_billing_admin")) {
      return NextResponse.json({ error: "erase_forbidden", detail: msg }, { status: 403 });
    }
    const reason = msg.includes("acceptance_required")
      ? "acceptance_required"
      : msg.includes("subject")
        ? "subject_required"
        : "erase_failed";
    return NextResponse.json({ error: reason, detail: msg }, { status: 400 });
  }
}
