import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedAdminSession, requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  loadManagedDocumentDataPolicyBundleEffect,
  saveManagedDocumentDataPolicyEffect,
} from "@/lib/managed/live/data-policy";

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
  const bundle = await Effect.runPromise(
    loadManagedDocumentDataPolicyBundleEffect({ orgId: auth.session.orgId })
  );
  return NextResponse.json(bundle);
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => ({}))) as {
    documents?: string;
    allowedProviders?: unknown;
  };
  const documents = body.documents;
  if (documents !== "not_chosen" && documents !== "cloud_allowed" && documents !== "local_only") {
    return NextResponse.json(
      { error: "documents must be not_chosen, cloud_allowed, or local_only" },
      { status: 400 }
    );
  }
  const allowedProviders = Array.isArray(body.allowedProviders)
    ? body.allowedProviders.filter((p): p is string => typeof p === "string" && !!p.trim())
    : [];
  try {
    const policy = await Effect.runPromise(
      saveManagedDocumentDataPolicyEffect({
        session: auth.session,
        documents,
        allowedProviders,
      })
    );
    return NextResponse.json({ policy });
  } catch (cause) {
    return NextResponse.json(
      { error: cause instanceof Error ? cause.message : "Could not save data policy" },
      { status: 400 }
    );
  }
}
