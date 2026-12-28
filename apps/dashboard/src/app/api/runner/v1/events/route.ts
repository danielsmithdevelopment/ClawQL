import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  applyRunnerEventsEffect,
  authenticatePendingOrgWipeTokenEffect,
  bearerRunnerToken,
  readRunnerRequestBody,
  RUNNER_REQUEST_MAX_BYTES,
  RunnerChannelError,
  runnerAuthFailure,
} from "@/lib/managed/live/runner-channel";
import { authenticateRunnerTokenEffect } from "@/lib/managed/live/runners";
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
    route: "runner-events",
    userId: token || (ip === UNKNOWN_CLIENT_IP ? "runner-events" : ip),
  });
  if (limited) return limited;
  if (!token) return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  const auth = await Effect.runPromiseExit(authenticateRunnerTokenEffect({ token }));
  if (auth._tag === "Failure") {
    const pendingWipe = await Effect.runPromise(authenticatePendingOrgWipeTokenEffect({ token }));
    if (pendingWipe) {
      // Review Fix 2: accept and discard unsent outbox events while an org wipe is
      // pending so the computer stays connected long enough to poll /commands,
      // receive `org.purge_local`, wipe local files, and confirm `wipedCommandId`.
      const rawDiscard = await readRunnerRequestBody(req, RUNNER_REQUEST_MAX_BYTES);
      let discarded = 0;
      if (rawDiscard.ok) {
        try {
          const parsed = JSON.parse(rawDiscard.text) as { envelopes?: unknown };
          if (Array.isArray(parsed?.envelopes)) discarded = parsed.envelopes.length;
        } catch {
          discarded = 0;
        }
      }
      return NextResponse.json({ applied: discarded, discardedForPendingWipe: true });
    }
    const failure = runnerAuthFailure(firstEffectFailureError(auth.cause));
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const raw = await readRunnerRequestBody(req, RUNNER_REQUEST_MAX_BYTES);
  if (!raw.ok) {
    return NextResponse.json({ error: "Request is too large" }, { status: 413 });
  }
  let body: { envelopes?: unknown } | null = null;
  try {
    body = JSON.parse(raw.text) as { envelopes?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid event" }, { status: 400 });
  }
  if (!body || !Array.isArray(body.envelopes)) {
    return NextResponse.json({ error: "Invalid event" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    applyRunnerEventsEffect({
      orgId: auth.value.orgId,
      runner: auth.value.runner,
      envelopes: body.envelopes,
    })
  );
  if (exit._tag === "Failure") {
    const channel = firstEffectFailureError(exit.cause);
    if (channel instanceof RunnerChannelError) {
      return NextResponse.json(channel.body, { status: channel.status });
    }
    return NextResponse.json({ error: "The channel is temporarily unavailable" }, { status: 503 });
  }
  if (!exit.value.ok) {
    return NextResponse.json({ expectedSeq: exit.value.expectedSeq }, { status: 409 });
  }
  return NextResponse.json({ applied: exit.value.applied });
}
