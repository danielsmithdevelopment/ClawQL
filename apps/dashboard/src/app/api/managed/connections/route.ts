import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { requireManagedAdminSession, requireManagedOrgSession } from "@/lib/api-auth";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  addOrRotateConnectionAccountEffect,
  ConnectionAccountsError,
  enableConnectionProviderEffect,
  removeConnectionAccountEffect,
} from "@/lib/managed/live/connection-accounts";
import { listConnectionCatalogForConsole } from "@/lib/managed/live/connection-catalog";
import { startConnectionOAuthEffect } from "@/lib/managed/live/connection-oauth";
import { listManagedConnectionsEffect } from "@/lib/managed/live/connections";
import { hostedGoogleConnectHidden } from "@/lib/managed/live/hosted-google-connect";
import { resolveTrustedOrgIdEffect } from "@/lib/managed/org-scope";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function guard() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function errorResponse(err: unknown): NextResponse {
  if (err instanceof ConnectionAccountsError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status },
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("not_billing_admin")) {
    return NextResponse.json({ error: "not_billing_admin", code: "not_billing_admin" }, { status: 403 });
  }
  return NextResponse.json({ error: msg || "Request failed" }, { status: 400 });
}

export async function GET(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  if (url.searchParams.get("view") === "catalog") {
    return NextResponse.json({ catalog: listConnectionCatalogForConsole() });
  }

  const result = await Effect.runPromise(
    listManagedConnectionsEffect({ orgId: auth.session.orgId }),
  );
  if (!hostedGoogleConnectHidden()) return NextResponse.json(result);
  return NextResponse.json({
    ...result,
    connections: result.connections.filter((connection) => connection.id !== "google"),
  });
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "connections",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    providerId?: string;
    secret?: string;
    handle?: string;
    ownership?: "org" | "personal";
    authMethod?: "api_key" | "oauth_code" | "oauth_client_credentials";
    accountId?: string;
    orgId?: string;
  };

  const orgResolved = await Effect.runPromise(
    resolveTrustedOrgIdEffect({
      sessionOrgId: auth.session.orgId,
      clientOrgId: body.orgId,
    }).pipe(
      Effect.map((orgId) => ({ ok: true as const, orgId })),
      Effect.catchTag("OrgScopeError", () => Effect.succeed({ ok: false as const })),
    ),
  );
  if (!orgResolved.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const session = { ...auth.session, orgId: orgResolved.orgId };

  try {
    if (body.action === "enable" || body.action === "add_connection") {
      if (!body.providerId?.trim()) {
        return NextResponse.json({ error: "providerId required" }, { status: 400 });
      }
      const result = await Effect.runPromise(
        enableConnectionProviderEffect({
          session,
          providerId: body.providerId,
        }),
      );
      return NextResponse.json({ ok: true, ...result });
    }

    if (body.action === "oauth_start") {
      if (!body.providerId?.trim()) {
        return NextResponse.json({ error: "providerId required" }, { status: 400 });
      }
      const result = await Effect.runPromise(
        startConnectionOAuthEffect({
          session,
          providerId: body.providerId,
          ownership: body.ownership,
          handle: body.handle,
          accountId: body.accountId,
        }),
      );
      return NextResponse.json(result);
    }

    if (body.action === "add_account" || body.action === "rotate" || !body.action) {
      if (!body.providerId?.trim()) {
        return NextResponse.json({ error: "providerId required" }, { status: 400 });
      }
      if (!body.secret?.trim()) {
        return NextResponse.json({ error: "secret required" }, { status: 400 });
      }
      const result = await Effect.runPromise(
        addOrRotateConnectionAccountEffect({
          session,
          providerId: body.providerId,
          secret: body.secret,
          handle: body.handle,
          ownership: body.ownership,
          authMethod: body.authMethod === "oauth_code" ? undefined : body.authMethod,
          accountId: body.action === "rotate" ? body.accountId : body.accountId,
        }),
      );
      // Never echo the secret — lastFour + account metadata only.
      return NextResponse.json({
        account: {
          id: result.account.id,
          connectionId: result.account.connectionId,
          providerId: result.account.providerId,
          handle: result.account.handle,
          ownership: result.account.ownership,
          authMethod: result.account.authMethod,
          lastFour: result.lastFour,
          status: result.account.status,
        },
        lastFour: result.lastFour,
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err) {
    captureManagedServerError(err instanceof Error ? err : new Error(String(err)), {
      route: "/api/managed/connections",
      method: "POST",
      orgId: session.orgId,
    });
    return errorResponse(err);
  }
}

export async function DELETE(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "connections",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    accountId?: string;
    orgId?: string;
  };
  if (!body.accountId?.trim()) {
    return NextResponse.json({ error: "accountId required" }, { status: 400 });
  }

  const orgResolved = await Effect.runPromise(
    resolveTrustedOrgIdEffect({
      sessionOrgId: auth.session.orgId,
      clientOrgId: body.orgId,
    }).pipe(
      Effect.map((orgId) => ({ ok: true as const, orgId })),
      Effect.catchTag("OrgScopeError", () => Effect.succeed({ ok: false as const })),
    ),
  );
  if (!orgResolved.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const result = await Effect.runPromise(
      removeConnectionAccountEffect({
        session: { ...auth.session, orgId: orgResolved.orgId },
        accountId: body.accountId.trim(),
      }),
    );
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
