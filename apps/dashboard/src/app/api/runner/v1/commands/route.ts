import { recordRunnerEventMetric } from "clawql-api";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  bearerRunnerToken,
  RunnerChannelError,
  runnerAuthFailure,
  waitForRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import {
  clientIpFromRequest,
  enforceManagedRateLimitAsync,
  UNKNOWN_CLIENT_IP,
} from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = bearerRunnerToken(req);
  const ip = clientIpFromRequest(req);
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "runner-commands",
    userId: token || (ip === UNKNOWN_CLIENT_IP ? "runner-commands" : ip),
  });
  if (limited) {
    recordRunnerEventMetric({ eventType: "commands", outcome: "rejected", failureReason: "other" });
    return limited;
  }
  if (!token) {
    recordRunnerEventMetric({ eventType: "commands", outcome: "rejected", failureReason: "auth" });
    return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  }
  const url = new URL(req.url);
  const ackRaw = url.searchParams.get("ack");
  const ack = ackRaw == null || ackRaw === "" ? null : Number(ackRaw);
  const wipedCommandId = url.searchParams.get("wipedCommandId")?.trim() || null;
  const exit = await Effect.runPromiseExit(
    waitForRunnerCommandsEffect({
      token,
      ack: ack != null && Number.isFinite(ack) ? ack : null,
      wipedCommandId,
      signal: req.signal,
    })
  );
  if (exit._tag === "Failure") {
    const error = firstEffectFailureError(exit.cause);
    if (error instanceof RunnerChannelError) {
      recordRunnerEventMetric({
        eventType: "commands",
        outcome: error.status >= 500 ? "error" : "rejected",
        failureReason: error.status === 401 || error.status === 403 ? "auth" : "storage",
      });
      return NextResponse.json(error.body, { status: error.status });
    }
    const failure = runnerAuthFailure(error);
    recordRunnerEventMetric({
      eventType: "commands",
      outcome: failure.status === 503 ? "error" : "rejected",
      failureReason: failure.status === 503 ? "storage" : "auth",
    });
    return NextResponse.json(failure.body, { status: failure.status });
  }
  recordRunnerEventMetric({ eventType: "commands", outcome: "ok" });
  return NextResponse.json({ commands: exit.value });
}
