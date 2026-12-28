import { recordRunnerEventMetric } from "clawql-api";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  authenticatePendingOrgWipeTokenEffect,
  bearerRunnerToken,
  parseRunnerCapabilities,
  readRunnerRequestBody,
  RUNNER_HELLO_MAX_BYTES,
  runnerAuthFailure,
} from "@/lib/managed/live/runner-channel";
import {
  authenticateRunnerTokenEffect,
  updateRunnerCapabilitiesEffect,
} from "@/lib/managed/live/runners";
import {
  clientIpFromRequest,
  enforceManagedRateLimitAsync,
  UNKNOWN_CLIENT_IP,
} from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = bearerRunnerToken(req);
  const ip = clientIpFromRequest(req);
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "runner-hello",
    userId: token || (ip === UNKNOWN_CLIENT_IP ? "runner-hello" : ip),
  });
  if (limited) {
    recordRunnerEventMetric({ eventType: "hello", outcome: "rejected", failureReason: "other" });
    return limited;
  }
  if (!token) {
    recordRunnerEventMetric({ eventType: "hello", outcome: "rejected", failureReason: "auth" });
    return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  }
  const auth = await Effect.runPromiseExit(authenticateRunnerTokenEffect({ token }));
  if (auth._tag === "Failure") {
    const pendingWipe = await Effect.runPromise(authenticatePendingOrgWipeTokenEffect({ token }));
    if (pendingWipe) {
      return NextResponse.json({ ok: true, pendingWipe: true });
    }
    const failure = runnerAuthFailure(firstEffectFailureError(auth.cause));
    recordRunnerEventMetric({
      eventType: "hello",
      outcome: failure.status === 503 ? "error" : "rejected",
      failureReason: failure.status === 503 ? "storage" : "auth",
    });
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const raw = await readRunnerRequestBody(req, RUNNER_HELLO_MAX_BYTES);
  if (!raw.ok) {
    recordRunnerEventMetric({
      eventType: "hello",
      outcome: "rejected",
      failureReason: "payload_too_large",
    });
    return NextResponse.json({ error: "Request is too large" }, { status: 413 });
  }
  let body: { capabilities?: unknown } | null = null;
  try {
    body = JSON.parse(raw.text) as { capabilities?: unknown };
  } catch {
    recordRunnerEventMetric({
      eventType: "hello",
      outcome: "rejected",
      failureReason: "validation",
    });
    return NextResponse.json({ error: "Invalid capabilities" }, { status: 400 });
  }
  const capabilities = parseRunnerCapabilities(body?.capabilities);
  if (!capabilities) {
    recordRunnerEventMetric({
      eventType: "hello",
      outcome: "rejected",
      failureReason: "validation",
    });
    return NextResponse.json({ error: "Invalid capabilities" }, { status: 400 });
  }
  const updated = await Effect.runPromiseExit(
    updateRunnerCapabilitiesEffect({
      orgId: auth.value.orgId,
      runnerId: auth.value.runner.id,
      capabilities,
    })
  );
  if (updated._tag === "Failure") {
    const failure = runnerAuthFailure(firstEffectFailureError(updated.cause));
    recordRunnerEventMetric({
      eventType: "hello",
      outcome: failure.status === 503 ? "error" : "rejected",
      failureReason: failure.status === 503 ? "storage" : "other",
    });
    return NextResponse.json(failure.body, { status: failure.status });
  }
  recordRunnerEventMetric({ eventType: "hello", outcome: "ok" });
  return NextResponse.json({ ok: true });
}
