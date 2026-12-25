import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  bearerRunnerToken,
  RunnerChannelError,
  waitForRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";

export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = bearerRunnerToken(req);
  if (!token) return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  const url = new URL(req.url);
  const ackRaw = url.searchParams.get("ack");
  const ack = ackRaw == null || ackRaw === "" ? null : Number(ackRaw);
  const exit = await Effect.runPromiseExit(
    waitForRunnerCommandsEffect({
      token,
      ack: ack != null && Number.isFinite(ack) ? ack : null,
    })
  );
  if (exit._tag === "Failure") {
    const error = firstEffectFailureError(exit.cause);
    if (error instanceof RunnerChannelError) {
      return NextResponse.json(error.body, { status: error.status });
    }
    return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  }
  return NextResponse.json({ commands: exit.value });
}
