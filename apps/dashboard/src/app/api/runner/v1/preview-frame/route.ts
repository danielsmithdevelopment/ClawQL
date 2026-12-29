/**
 * Dedicated out-of-band runner preview frame upload endpoint (T42d review item 2 & 3).
 *
 * - Frames NEVER pass through `~/.ClawQL/runner/outbox`, NEVER consume thread `seq`,
 *   and NEVER touch `clawql_state` or server disk.
 * - Authenticated with the paired computer's bearer token and bound to the thread's
 *   org, runner, and owner.
 * - Stores ONLY the newest encrypted frame in `public.clawql_preview_frames` (UNLOGGED,
 *   30s TTL) or in-memory LRU when Postgres is unset.
 * - Returns `{ ok: true, watcherActive }` so the runner pauses screenshot capture after
 *   10 seconds with no console viewer polling.
 */
import { createHash } from "node:crypto";

import { RUNNER_PREVIEW_FRAME_MAX_BYTES, RUNNER_PREVIEW_WATCHER_PAUSE_MS } from "clawql-agents";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { rememberPreviewFrameEffect } from "@/lib/managed/live/agent-chat-preview-ephemeral";
import { readHostedPreviewStateEffect } from "@/lib/managed/live/agent-chat-preview-store";
import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";
import {
  bearerRunnerToken,
  ensureRunnerExpirySweeperStarted,
  readRunnerRequestBody,
  runnerAuthFailure,
} from "@/lib/managed/live/runner-channel";
import { authenticateRunnerTokenEffect } from "@/lib/managed/live/runners";
import {
  clientIpFromRequest,
  enforceManagedRateLimitAsync,
  UNKNOWN_CLIENT_IP,
} from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

/** Max JSON request body (base64 of <= 256 KiB raw JPEG + metadata). */
const RUNNER_PREVIEW_FRAME_REQUEST_MAX_BYTES = 384 * 1024;

type PreviewFrameUploadBody = {
  sessionId?: unknown;
  previewId?: unknown;
  frameSeq?: unknown;
  mimeType?: unknown;
  dataBase64?: unknown;
  sha256?: unknown;
  width?: unknown;
  height?: unknown;
  url?: unknown;
  title?: unknown;
};

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = bearerRunnerToken(req);
  const ip = clientIpFromRequest(req);
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "runner-preview-frame",
    userId: token || (ip === UNKNOWN_CLIENT_IP ? "runner-preview-frame" : ip),
  });
  if (limited) return limited;
  if (!token) return NextResponse.json({ error: "Pairing failed" }, { status: 401 });

  const auth = await Effect.runPromiseExit(authenticateRunnerTokenEffect({ token, touch: false }));
  if (auth._tag === "Failure") {
    const failure = runnerAuthFailure(firstEffectFailureError(auth.cause));
    return NextResponse.json(failure.body, { status: failure.status });
  }

  const raw = await readRunnerRequestBody(req, RUNNER_PREVIEW_FRAME_REQUEST_MAX_BYTES);
  if (!raw.ok) {
    return NextResponse.json({ error: "Frame payload is too large" }, { status: 413 });
  }
  let body: PreviewFrameUploadBody | null = null;
  try {
    body = JSON.parse(raw.text) as PreviewFrameUploadBody;
  } catch {
    return NextResponse.json({ error: "Invalid preview frame" }, { status: 400 });
  }
  if (
    !body ||
    typeof body.sessionId !== "string" ||
    !body.sessionId.trim() ||
    typeof body.previewId !== "string" ||
    !body.previewId.trim() ||
    typeof body.frameSeq !== "number" ||
    !Number.isFinite(body.frameSeq) ||
    body.mimeType !== "image/jpeg" ||
    typeof body.dataBase64 !== "string" ||
    !body.dataBase64.trim() ||
    typeof body.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(body.sha256) ||
    typeof body.width !== "number" ||
    !Number.isFinite(body.width) ||
    typeof body.height !== "number" ||
    !Number.isFinite(body.height)
  ) {
    return NextResponse.json({ error: "Invalid preview frame" }, { status: 400 });
  }

  const sessionId = body.sessionId.trim();
  const orgId = auth.value.orgId;
  const runner = auth.value.runner;

  const session = await Effect.runPromise(
    getAgentChatSessionEffect({ id: sessionId, orgId, includeDeleted: true }).pipe(
      Effect.orElseSucceed(() => null)
    )
  );
  if (
    !session ||
    session.deletedAt ||
    session.runnerId !== runner.id ||
    !session.createdByUserId ||
    session.createdByUserId !== runner.ownerUserId
  ) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const rawBytes = Buffer.from(body.dataBase64, "base64");
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > RUNNER_PREVIEW_FRAME_MAX_BYTES) {
    return NextResponse.json({ error: "Frame exceeds 256 KiB limit" }, { status: 413 });
  }

  // Review item 4: Refuse incoming frames whenever the preview browser is closed!
  const state = await Effect.runPromise(
    readHostedPreviewStateEffect({ orgId, sessionId }).pipe(Effect.orElseSucceed(() => null))
  );
  const incomingPreviewId = body.previewId.trim();
  if (
    !state ||
    !state.browser.open ||
    (state.browser.previewId && state.browser.previewId !== incomingPreviewId)
  ) {
    return NextResponse.json(
      { error: "Preview browser is closed", code: "preview_closed", watcherActive: false },
      { status: 409 }
    );
  }

  const computedSha256 = createHash("sha256").update(rawBytes).digest("hex");
  const stored = await Effect.runPromiseExit(
    rememberPreviewFrameEffect({
      orgId,
      sessionId,
      runnerId: runner.id,
      ownerUserId: session.createdByUserId,
      previewId: incomingPreviewId,
      frameSeq: Math.floor(body.frameSeq),
      mimeType: "image/jpeg",
      dataBase64: body.dataBase64,
      sha256: computedSha256,
      width: Math.floor(body.width),
      height: Math.floor(body.height),
      url: typeof body.url === "string" ? body.url : null,
      title: typeof body.title === "string" ? body.title : null,
    })
  );
  if (stored._tag === "Failure") {
    return NextResponse.json({ error: "Could not store live frame" }, { status: 503 });
  }

  ensureRunnerExpirySweeperStarted(process.env);
  const lastRequestedMs = state.lastFrameRequestedAt ? Date.parse(state.lastFrameRequestedAt) : NaN;
  const watcherActive =
    Number.isFinite(lastRequestedMs) &&
    Date.now() - lastRequestedMs < RUNNER_PREVIEW_WATCHER_PAUSE_MS;

  return NextResponse.json({ ok: true, watcherActive });
}
