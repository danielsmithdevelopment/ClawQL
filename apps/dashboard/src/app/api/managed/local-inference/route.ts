import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  applyLocalInferenceVerifyReportEffect,
  consumeLocalInferenceMeshEffect,
  detectLocalInferenceHardwareEffect,
  getLocalInferenceStateEffect,
  markLocalInferencePwaEffect,
  parseVerifyReport,
  registerLocalInferenceEndpointEffect,
  saveLocalInferenceInstallEffect,
} from "@/lib/managed/live/local-inference";

export const runtime = "nodejs";

function managedOnly(): NextResponse | null {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function fail(cause: unknown, status = 400): NextResponse {
  return NextResponse.json(
    {
      error: cause instanceof Error ? cause.message : String(cause),
    },
    { status },
  );
}

export async function GET(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;
  try {
    const state = await Effect.runPromise(
      getLocalInferenceStateEffect({
        orgId: auth.session.orgId,
        hostHeader: req.headers.get("host"),
      }),
    );
    return NextResponse.json(state);
  } catch (cause) {
    return fail(cause, 500);
  }
}

export async function POST(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = typeof body.action === "string" ? body.action : "";
  const orgId = auth.session.orgId;
  const hostHeader = req.headers.get("host");

  try {
    if (action === "detect") {
      const stored = await Effect.runPromise(
        detectLocalInferenceHardwareEffect({
          orgId,
          hostHeader,
          browserReport:
            body.browserReport && typeof body.browserReport === "object"
              ? (body.browserReport as {
                  memoryBytes?: number | null;
                  cpuCount?: number | null;
                  platform?: string | null;
                  gpuModel?: string | null;
                  webgpu?: boolean | null;
                })
              : null,
        }),
      );
      return NextResponse.json(stored);
    }

    if (action === "install") {
      const origin =
        (typeof body.consoleOrigin === "string" && body.consoleOrigin.trim()) ||
        req.headers.get("origin") ||
        "";
      const stored = await Effect.runPromise(
        saveLocalInferenceInstallEffect({ orgId, consoleOrigin: origin }),
      );
      return NextResponse.json(stored);
    }

    if (action === "mesh") {
      const authKey = typeof body.authKey === "string" ? body.authKey : "";
      const result = await Effect.runPromise(
        consumeLocalInferenceMeshEffect({
          orgId,
          authKey,
          controlPlane: body.controlPlane,
          certTier: body.certTier,
          loginServer: typeof body.loginServer === "string" ? body.loginServer : null,
          hostHeader,
        }),
      );
      return NextResponse.json({ ...result.stored, meshDetail: result.meshDetail });
    }

    if (action === "register") {
      const stored = await Effect.runPromise(
        registerLocalInferenceEndpointEffect({
          orgId,
          httpsUrl: typeof body.httpsUrl === "string" ? body.httpsUrl : "",
          nodeName: typeof body.nodeName === "string" ? body.nodeName : null,
        }),
      );
      return NextResponse.json(stored);
    }

    if (action === "verify") {
      const outcome = await Effect.runPromise(
        applyLocalInferenceVerifyReportEffect({
          orgId,
          report: parseVerifyReport(body),
        }),
      );
      return NextResponse.json(outcome);
    }

    if (action === "pwa") {
      const stored = await Effect.runPromise(markLocalInferencePwaEffect({ orgId }));
      return NextResponse.json(stored);
    }

    return NextResponse.json(
      { error: "Unknown local-inference action. Use detect, install, mesh, register, verify, or pwa." },
      { status: 400 },
    );
  } catch (cause) {
    return fail(cause);
  }
}
