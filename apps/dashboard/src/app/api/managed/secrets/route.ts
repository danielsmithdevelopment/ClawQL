import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  configureSecretsManagerEffect,
  disconnectSecretsManagerEffect,
  getSecretsManagerStatusEffect,
  importSecretsManagerFieldEffect,
  listSecretsManagerFieldsEffect,
  listSecretsManagerItemsEffect,
  listSecretsManagerVaultsEffect,
  SecretsManagerError,
} from "@/lib/managed/live/secrets-manager";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function guard() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function errorResponse(err: unknown): NextResponse {
  if (err instanceof SecretsManagerError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  return NextResponse.json({ error: "Secrets manager request failed" }, { status: 400 });
}

export async function GET(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  try {
    const result = await Effect.runPromise(
      getSecretsManagerStatusEffect({ orgId: auth.session.orgId }),
    );
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "secrets-manager",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    mode?: string;
    endpoint?: string;
    token?: string;
    vaultId?: string;
    itemId?: string;
    fieldId?: string;
    fieldLabel?: string;
    vaultProperty?: string;
  };

  try {
    if (body.action === "configure") {
      const result = await Effect.runPromise(
        configureSecretsManagerEffect({
          session: auth.session,
          mode: body.mode ?? "",
          endpoint: body.endpoint ?? "",
          token: body.token ?? "",
        }),
      );
      return NextResponse.json(result);
    }
    if (body.action === "disconnect") {
      const result = await Effect.runPromise(
        disconnectSecretsManagerEffect({ session: auth.session }),
      );
      return NextResponse.json(result);
    }
    if (body.action === "list_vaults") {
      const vaults = await Effect.runPromise(
        listSecretsManagerVaultsEffect({ orgId: auth.session.orgId }),
      );
      return NextResponse.json({ vaults });
    }
    if (body.action === "list_items") {
      const items = await Effect.runPromise(
        listSecretsManagerItemsEffect({
          orgId: auth.session.orgId,
          vaultId: body.vaultId ?? "",
        }),
      );
      return NextResponse.json({ items });
    }
    if (body.action === "list_fields") {
      const fields = await Effect.runPromise(
        listSecretsManagerFieldsEffect({
          orgId: auth.session.orgId,
          vaultId: body.vaultId ?? "",
          itemId: body.itemId ?? "",
        }),
      );
      return NextResponse.json({ fields });
    }
    if (body.action === "import") {
      const result = await Effect.runPromise(
        importSecretsManagerFieldEffect({
          session: auth.session,
          vaultId: body.vaultId ?? "",
          itemId: body.itemId ?? "",
          fieldId: body.fieldId,
          fieldLabel: body.fieldLabel,
          vaultProperty: body.vaultProperty ?? "",
        }),
      );
      return NextResponse.json(result);
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err) {
    return errorResponse(err);
  }
}
