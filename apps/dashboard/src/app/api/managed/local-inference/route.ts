import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedAdminSession, requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import QRCode from "qrcode";

import {
  hostedExecutionBlockedBody,
  isHostedExecutionBlockedError,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  applyLocalInferenceVerifyReportEffect,
  consumeLocalInferenceMeshEffect,
  detectLocalInferenceHardwareEffect,
  getLocalInferenceStateEffect,
  markLocalInferencePwaEffect,
  parseVerifyReport,
  registerLocalInferenceEndpointEffect,
  removeLocalInferenceEndpointEffect,
  saveLocalInferenceInstallEffect,
} from "@/lib/managed/live/local-inference";
import {
  parseDeviceReport,
  reportLocalInferenceDeviceEffect,
} from "@/lib/managed/live/local-inference-devices";
import {
  consumeLocalInferencePairingEffect,
  issueLocalInferencePairingEffect,
} from "@/lib/managed/live/local-inference-pairing";
import { recordLocalInferenceFunnelEventEffect } from "@/lib/managed/live/local-inference-telemetry";

export const runtime = "nodejs";

function managedOnly(): NextResponse | null {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function fail(cause: unknown, status = 400): NextResponse {
  if (isHostedExecutionBlockedError(cause)) {
    return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
  }
  return NextResponse.json(
    {
      error: cause instanceof Error ? cause.message : String(cause),
    },
    { status }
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
      })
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
        })
      );
      return NextResponse.json(stored);
    }

    if (action === "install") {
      const admin = await requireManagedAdminSession(req);
      if (!admin.ok) return admin.response;
      const origin =
        (typeof body.consoleOrigin === "string" && body.consoleOrigin.trim()) ||
        req.headers.get("origin") ||
        "";
      const stored = await Effect.runPromise(
        saveLocalInferenceInstallEffect({ orgId: admin.session.orgId, consoleOrigin: origin })
      );
      return NextResponse.json(stored);
    }

    if (action === "mesh") {
      const admin = await requireManagedAdminSession(req);
      if (!admin.ok) return admin.response;
      const authKey = typeof body.authKey === "string" ? body.authKey : "";
      const result = await Effect.runPromise(
        consumeLocalInferenceMeshEffect({
          orgId: admin.session.orgId,
          authKey,
          controlPlane: body.controlPlane,
          certTier: body.certTier,
          loginServer: typeof body.loginServer === "string" ? body.loginServer : null,
          hostHeader,
        })
      );
      return NextResponse.json({ ...result.stored, meshDetail: result.meshDetail });
    }

    if (action === "register") {
      const admin = await requireManagedAdminSession(req);
      if (!admin.ok) return admin.response;
      const stored = await Effect.runPromise(
        registerLocalInferenceEndpointEffect({
          orgId: admin.session.orgId,
          httpsUrl: typeof body.httpsUrl === "string" ? body.httpsUrl : "",
          nodeName: typeof body.nodeName === "string" ? body.nodeName : null,
        })
      );
      return NextResponse.json(stored);
    }

    if (action === "remove") {
      const admin = await requireManagedAdminSession(req);
      if (!admin.ok) return admin.response;
      const stored = await Effect.runPromise(
        removeLocalInferenceEndpointEffect({
          orgId: admin.session.orgId,
          actor: admin.session.email,
        })
      );
      return NextResponse.json(stored);
    }

    if (action === "verify") {
      const outcome = await Effect.runPromise(
        applyLocalInferenceVerifyReportEffect({
          orgId,
          report: parseVerifyReport(body),
        })
      );
      return NextResponse.json(outcome);
    }

    if (action === "pwa") {
      const stored = await Effect.runPromise(markLocalInferencePwaEffect({ orgId }));
      return NextResponse.json(stored);
    }

    if (action === "issuePairing") {
      const origin =
        (typeof body.consoleOrigin === "string" && body.consoleOrigin.trim()) ||
        req.headers.get("origin") ||
        "";
      if (!origin) {
        return fail(new Error("Pair phone: console origin is required to build the QR URL."));
      }
      const channel = body.channel === "link" ? "link" : "qr";
      const issued = await Effect.runPromise(
        issueLocalInferencePairingEffect({ orgId, consoleOrigin: origin, channel })
      );
      await Effect.runPromise(recordLocalInferenceFunnelEventEffect({ orgId, step: "pair" }));
      if (channel === "link") {
        return NextResponse.json({
          ...issued.stored,
          pairingLinkUrl: issued.url,
          pairingLinkExpiresAt: issued.expiresAt,
        });
      }
      const svg = await QRCode.toString(issued.url, { type: "svg", margin: 1, width: 240 });
      return NextResponse.json({
        ...issued.stored,
        pairingSvg: svg,
        pairingExpiresAt: issued.expiresAt,
        pairingRotateAfterMs: issued.rotateAfterMs,
      });
    }

    if (action === "consumePairing") {
      const token = typeof body.token === "string" ? body.token : "";
      const consumed = await Effect.runPromise(
        consumeLocalInferencePairingEffect({ orgId, token })
      );
      return NextResponse.json({
        ...consumed.stored,
        pairedHttpsUrl: consumed.httpsUrl,
        pairedNodeName: consumed.nodeName,
        pairedControlPlane: consumed.controlPlane,
        pairedMeshLoginServer: consumed.meshLoginServer,
      });
    }

    if (action === "reportDevice") {
      const stored = await Effect.runPromise(
        reportLocalInferenceDeviceEffect({
          orgId,
          report: parseDeviceReport(body),
        })
      );
      return NextResponse.json(stored);
    }

    return NextResponse.json(
      {
        error:
          "Unknown local-inference action. Use detect, install, mesh, register, remove, verify, pwa, issuePairing, consumePairing, or reportDevice.",
      },
      { status: 400 }
    );
  } catch (cause) {
    return fail(cause);
  }
}
