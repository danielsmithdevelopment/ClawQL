import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  issueManagedKeyEffect,
  listManagedKeysEffect,
  refusedKeyPermissions,
  refusedKeyPermissionsMessage,
  revokeManagedKeyEffect,
} from "@/lib/managed/live/keys";
import { resolveTrustedOrgIdEffect } from "@/lib/managed/org-scope";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";
import { requireManagedAdminSession } from "@/lib/api-auth";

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
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const result = await Effect.runPromise(listManagedKeysEffect({ orgId: auth.session.orgId }));
  return NextResponse.json(result);
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "api-keys",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    name?: string;
    keyId?: string;
    scope?: string[];
    teamId?: string;
    expiresAt?: string;
    aiProvider?: string | null;
    /** Rejected when present and not equal to the trusted session/env org (IDOR). */
    orgId?: string;
  };

  const session = auth.session;
  const orgResolved = await Effect.runPromise(
    resolveTrustedOrgIdEffect({
      sessionOrgId: session.orgId,
      clientOrgId: body.orgId,
    }).pipe(
      Effect.map((orgId) => ({ ok: true as const, orgId })),
      Effect.catchTag("OrgScopeError", () => Effect.succeed({ ok: false as const }))
    )
  );
  if (!orgResolved.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const { orgId } = orgResolved;

  if (body.action === "revoke") {
    if (!body.keyId?.trim()) {
      return NextResponse.json({ error: "keyId required" }, { status: 400 });
    }
    const revokeResult = await Effect.runPromise(
      revokeManagedKeyEffect({
        keyId: body.keyId.trim(),
        orgId,
        actor: session.displayName || session.email,
      }).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((e) =>
          Effect.succeed({
            ok: false as const,
            reason:
              e && typeof e === "object" && "reason" in e
                ? String((e as { reason: string }).reason)
                : "Revoke failed",
          })
        )
      )
    );
    if (!revokeResult.ok) {
      if (revokeResult.reason === "org_mismatch") {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      return NextResponse.json({ error: "Revoke failed" }, { status: 400 });
    }
    return NextResponse.json(revokeResult.value);
  }

  if (body.action === "set_ai_provider") {
    if (!body.keyId?.trim()) {
      return NextResponse.json({ error: "keyId required" }, { status: 400 });
    }
    const { setManagedKeyAiProviderEffect } = await import("@/lib/managed/live/keys");
    const setResult = await Effect.runPromise(
      setManagedKeyAiProviderEffect({
        keyId: body.keyId.trim(),
        orgId,
        aiProvider: body.aiProvider ?? null,
        actor: session.userId,
      }).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((e) =>
          Effect.succeed({
            ok: false as const,
            reason:
              e && typeof e === "object" && "reason" in e
                ? String((e as { reason: string }).reason)
                : "Could not set aiProvider",
          })
        )
      )
    );
    if (!setResult.ok) {
      return NextResponse.json({ error: setResult.reason }, { status: 400 });
    }
    return NextResponse.json(setResult.value);
  }

  const name = body.name?.trim();
  if (!name) {
    return NextResponse.json({ error: "name required" }, { status: 400 });
  }
  if (typeof body.aiProvider === "string" && body.aiProvider.trim()) {
    const { isKnownApiKeyAiProvider, CONSOLE_RUNNER_AGENT_IDS } = await import("clawql-agents");
    const raw = body.aiProvider.trim().toLowerCase();
    const allowed =
      isKnownApiKeyAiProvider(raw) || (CONSOLE_RUNNER_AGENT_IDS as readonly string[]).includes(raw);
    if (!allowed) {
      return NextResponse.json(
        { error: "aiProvider must be a known provider, an agent id, local, or unset" },
        { status: 400 }
      );
    }
  }

  const refused = refusedKeyPermissions(body.scope);
  if (refused.length > 0) {
    return NextResponse.json({ error: refusedKeyPermissionsMessage(refused) }, { status: 400 });
  }

  const exit = await Effect.runPromiseExit(
    issueManagedKeyEffect({
      name,
      subjectId: session.userId,
      orgId,
      teamId: body.teamId,
      scope: body.scope,
      expiresAt: body.expiresAt,
      aiProvider: typeof body.aiProvider === "string" ? body.aiProvider : undefined,
      actor: session.displayName || session.email,
    })
  );
  if (exit._tag === "Failure") {
    captureManagedServerError(new Error("Issue failed"), {
      route: "/api/managed/keys",
      method: "POST",
      orgId,
    });
    return NextResponse.json(
      {
        error:
          "Issue failed — use CLAWQL_MANAGED_DATA_SOURCE=live (or auto) with a writable CLAWQL_HOME",
      },
      { status: 400 }
    );
  }
  return NextResponse.json(exit.value);
}
