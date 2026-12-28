/**
 * T16 step 8 — Authenticated original document serving route.
 *
 * Enforces session authentication, org isolation (org B gets 404), and T43
 * `canReadNote` visibility on the linked note. Sends `Content-Disposition` and
 * `X-Content-Type-Options: nosniff` and never renders uploaded HTML/SVG.
 */
import { recordCrossOrgRefusalMetric } from "clawql-api";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  resolveReadableOriginalDocumentEffect,
  resolveReadableScanPageImageEffect,
} from "@/lib/managed/live/memory-upload";
import { refuseCrossOrgRequestParam } from "@/lib/managed/org-scope";

export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const crossOrg = refuseCrossOrgRequestParam({
    req,
    trustedOrgId: auth.session.orgId,
    surface: "documents",
  });
  if (crossOrg) return crossOrg;

  const url = new URL(req.url);
  const notePath = url.searchParams.get("notePath")?.trim() || null;
  const uploadId = url.searchParams.get("uploadId")?.trim() || null;
  const download = url.searchParams.get("download") === "1";
  const pageImageRaw = url.searchParams.get("pageImage")?.trim();

  if (notePath) {
    const orgPrefixMatch = /^\/?orgs\/([^/]+)\//.exec(notePath);
    if (orgPrefixMatch?.[1] && orgPrefixMatch[1] !== auth.session.orgId.trim()) {
      recordCrossOrgRefusalMetric("documents");
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }
  }

  if (!notePath && !uploadId) {
    return NextResponse.json({ error: "notePath or uploadId is required" }, { status: 400 });
  }

  if (pageImageRaw) {
    const pageNum = Number.parseInt(pageImageRaw, 10);
    if (!Number.isFinite(pageNum) || pageNum < 1) {
      return NextResponse.json({ error: "Invalid pageImage" }, { status: 400 });
    }
    const img = await Effect.runPromise(
      resolveReadableScanPageImageEffect({
        orgId: auth.session.orgId,
        requesterUserId: auth.session.userId,
        notePath,
        uploadId,
        page: pageNum,
      })
    ).catch(() => null);
    if (!img) {
      return NextResponse.json({ error: "Page image not found" }, { status: 404 });
    }
    return new NextResponse(new Uint8Array(img.bytes), {
      status: 200,
      headers: {
        "Content-Type": img.contentType,
        "Content-Disposition": `inline; filename="page-${pageNum}.png"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  }

  const resolved = await Effect.runPromise(
    resolveReadableOriginalDocumentEffect({
      orgId: auth.session.orgId,
      requesterUserId: auth.session.userId,
      notePath,
      uploadId,
      download,
    })
  ).catch(() => null);

  if (!resolved) {
    return NextResponse.json({ error: "Document not found" }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(resolved.bytes), {
    status: 200,
    headers: {
      "Content-Type": resolved.contentType,
      "Content-Disposition": resolved.contentDisposition,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}
