import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { bearerRunnerToken, parseRunnerCapabilities } from "@/lib/managed/live/runner-channel";
import {
  authenticateRunnerTokenEffect,
  updateRunnerCapabilitiesEffect,
} from "@/lib/managed/live/runners";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = bearerRunnerToken(req);
  if (!token) return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { capabilities?: unknown } | null;
  const capabilities = parseRunnerCapabilities(body?.capabilities);
  if (!capabilities) {
    return NextResponse.json({ error: "Invalid capabilities" }, { status: 400 });
  }
  const auth = await Effect.runPromiseExit(authenticateRunnerTokenEffect({ token }));
  if (auth._tag === "Failure") {
    return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  }
  const updated = await Effect.runPromiseExit(
    updateRunnerCapabilitiesEffect({
      orgId: auth.value.orgId,
      runnerId: auth.value.runner.id,
      capabilities,
    })
  );
  if (updated._tag === "Failure") {
    return NextResponse.json({ error: "Pairing failed" }, { status: 401 });
  }
  return NextResponse.json({ ok: true });
}
