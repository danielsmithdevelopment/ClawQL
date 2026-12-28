/** Agent Chat hosted-browser POST actions (self-hosted and T42d paired-computer preview). */
import type { PreviewBrowserInput } from "clawql-agents";
import { NextResponse } from "next/server";

import { sessionIsAdmin } from "@/lib/api-auth";
import {
  formatVisualReplyDraft,
  journalHostedBrowserCapture,
  postHostedBrowserAction,
} from "@/lib/managed/live/agent-chat-hosted-browser";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import {
  captureHostedAgentChatPreview,
  closeHostedAgentChatPreview,
  decideHostedAgentChatPreview,
  inputHostedAgentChatPreview,
  navigateHostedAgentChatPreview,
  readHostedAgentChatPreviewStatus,
  resizeHostedAgentChatPreview,
  startHostedAgentChatPreview,
} from "@/lib/managed/live/agent-chat-runner-preview";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

function parsePreviewInput(raw: Record<string, unknown> | undefined): PreviewBrowserInput | null {
  if (!raw || typeof raw !== "object") return null;
  const kind = raw.kind;
  if (kind === "click") {
    const x = Number(raw.x);
    const y = Number(raw.y);
    const frameWidth = Number(raw.frameWidth);
    const frameHeight = Number(raw.frameHeight);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(frameWidth) ||
      !Number.isFinite(frameHeight)
    ) {
      return null;
    }
    return { kind: "click", x, y, frameWidth, frameHeight };
  }
  if (kind === "type") {
    if (typeof raw.text !== "string") return null;
    return { kind: "type", text: raw.text };
  }
  if (kind === "key") {
    if (typeof raw.key !== "string" || !raw.key.trim()) return null;
    return { kind: "key", key: raw.key };
  }
  if (kind === "scroll") {
    const deltaY = Number(raw.deltaY);
    if (!Number.isFinite(deltaY)) return null;
    const x = raw.x !== undefined ? Number(raw.x) : undefined;
    const y = raw.y !== undefined ? Number(raw.y) : undefined;
    return {
      kind: "scroll",
      deltaY,
      ...(x !== undefined && Number.isFinite(x) ? { x } : {}),
      ...(y !== undefined && Number.isFinite(y) ? { y } : {}),
    };
  }
  return null;
}

export async function handleHostedBrowser(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  const sessionId = body.sessionId?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId });
  if (!allowed.ok) return allowed.response;
  const browserAction = body.browserAction?.trim() || "status";

  if (isHostedExecutionBlocked(process.env)) {
    const actor = {
      orgId: auth.session.orgId,
      sessionId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    };
    try {
      if (browserAction === "status") {
        const status = await readHostedAgentChatPreviewStatus(actor);
        return NextResponse.json({ status, ...status, source: "live" });
      }
      if (browserAction === "decide") {
        if (body.decision !== "allow-once" && body.decision !== "reject-once") {
          return NextResponse.json({ error: "decision is required" }, { status: 400 });
        }
        const target = body.target === "dev_server" ? "dev_server" : "browser";
        const status = await decideHostedAgentChatPreview({
          ...actor,
          target,
          decision: body.decision,
          expectedCommandHash:
            typeof body.expectedCommandHash === "string" ? body.expectedCommandHash : undefined,
        });
        return NextResponse.json({ status, ...status, source: "live" });
      }
      if (browserAction === "start") {
        const status = await startHostedAgentChatPreview({
          ...actor,
          viewportWidth: typeof body.width === "number" ? body.width : undefined,
          viewportHeight: typeof body.height === "number" ? body.height : undefined,
        });
        return NextResponse.json({ status, ...status, source: "live" });
      }
      if (browserAction === "navigate") {
        const status = await navigateHostedAgentChatPreview({
          ...actor,
          url: typeof body.url === "string" ? body.url : undefined,
          port: typeof body.port === "number" ? body.port : undefined,
        });
        return NextResponse.json({ status, ...status, source: "live" });
      }
      if (browserAction === "input") {
        const parsed = parsePreviewInput(body.input);
        if (!parsed) {
          return NextResponse.json({ error: "Valid browser input is required" }, { status: 400 });
        }
        const result = await inputHostedAgentChatPreview({ ...actor, input: parsed });
        return NextResponse.json({ ok: result.ok, status: result.status, source: "live" });
      }
      if (browserAction === "resize") {
        const width = Number(body.width);
        const height = Number(body.height);
        if (!Number.isFinite(width) || !Number.isFinite(height)) {
          return NextResponse.json({ error: "width and height are required" }, { status: 400 });
        }
        const status = await resizeHostedAgentChatPreview({ ...actor, width, height });
        return NextResponse.json({ status, ...status, source: "live" });
      }
      if (browserAction === "capture") {
        const captured = await captureHostedAgentChatPreview({
          ...actor,
          x: typeof body.x === "number" ? body.x : undefined,
          y: typeof body.y === "number" ? body.y : undefined,
          frameWidth: typeof body.frameWidth === "number" ? body.frameWidth : undefined,
          frameHeight: typeof body.frameHeight === "number" ? body.frameHeight : undefined,
        });
        return NextResponse.json({
          session: captured.session,
          capture: captured.capture,
          draft: captured.draft,
          source: "live",
        });
      }
      if (browserAction === "close") {
        const target =
          body.target === "browser" || body.target === "dev_server" || body.target === "all"
            ? body.target
            : "all";
        const closed = await closeHostedAgentChatPreview({
          ...actor,
          target,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        return NextResponse.json({ ...closed, source: "live" });
      }
      return NextResponse.json({ error: "unknown_browser_action" }, { status: 400 });
    } catch (error) {
      if (error instanceof RunnerControlError) {
        return NextResponse.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          { status: error.status }
        );
      }
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "The preview browser is unavailable." },
        { status: 503 }
      );
    }
  }

  try {
    if (browserAction === "capture") {
      const result = await postHostedBrowserAction({
        orgId: auth.session.orgId,
        sessionId,
        body: {
          action: "capture",
          x: body.x,
          y: body.y,
          frameWidth: body.frameWidth,
          frameHeight: body.frameHeight,
        },
      });
      if (result.status !== 200) {
        return NextResponse.json(result.body, { status: result.status === 503 ? 503 : 400 });
      }
      const payload = result.body as {
        capture?: {
          url: string;
          selector: string;
          html: string;
          css: string;
          pngBase64: string;
        };
      };
      if (!payload.capture?.html) {
        return NextResponse.json({ error: "Capture did not record HTML." }, { status: 400 });
      }
      const journaled = await journalHostedBrowserCapture({
        orgId: auth.session.orgId,
        sessionId,
        capture: payload.capture,
      });
      return NextResponse.json({
        session: journaled.session,
        capture: journaled.capture,
        draft: formatVisualReplyDraft(journaled.capture),
        source: "live",
      });
    }
    const result = await postHostedBrowserAction({
      orgId: auth.session.orgId,
      sessionId,
      body: {
        action: browserAction,
        url: body.url,
        port: body.port,
        input: body.input,
      },
    });
    return NextResponse.json(result.body, {
      status: result.status === 200 ? 200 : result.status,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "The browser is unavailable." },
      { status: 503 }
    );
  }
}
