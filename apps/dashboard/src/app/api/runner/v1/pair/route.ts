import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { runnerAuthFailure } from "@/lib/managed/live/runner-channel";
import { consumePairingCodeEffect, PAIRING_FAILED_BODY } from "@/lib/managed/live/runners";
import {
  clientIpFromRequest,
  enforceManagedRateLimitAsync,
  UNKNOWN_CLIENT_IP,
} from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function pairingFailed(): NextResponse {
  return NextResponse.json(PAIRING_FAILED_BODY, { status: 401 });
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const ip = clientIpFromRequest(req);
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "runner-pair",
    userId: ip === UNKNOWN_CLIENT_IP ? "runner-pair" : ip,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => null)) as {
    code?: unknown;
    label?: unknown;
    platform?: unknown;
    runnerVersion?: unknown;
  } | null;
  if (!body || typeof body !== "object") return pairingFailed();

  const code = typeof body.code === "string" ? body.code : "";
  const label = typeof body.label === "string" ? body.label : "";
  const platform = typeof body.platform === "string" ? body.platform : "";
  const runnerVersion = typeof body.runnerVersion === "string" ? body.runnerVersion : "";
  if (!code || !label || !platform || !runnerVersion) return pairingFailed();

  const paired = await Effect.runPromiseExit(
    consumePairingCodeEffect({ code, label, platform, runnerVersion })
  );
  if (paired._tag === "Failure") {
    const failure = runnerAuthFailure(firstEffectFailureError(paired.cause));
    return NextResponse.json(failure.body, { status: failure.status });
  }

  await Effect.runPromise(
    appendManagedAuditRuntimeEffect({
      orgId: paired.value.orgId,
      actor: paired.value.runnerId,
      action: "runner.pair",
      outcome: `Paired computer ${paired.value.runnerId}`,
      tone: "ok",
    })
  );

  return NextResponse.json({
    runnerId: paired.value.runnerId,
    token: paired.value.token,
  });
}
