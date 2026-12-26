/** Agent Chat hosted-browser POST actions. */
import { NextResponse } from "next/server";

import {
  formatVisualReplyDraft,
  journalHostedBrowserCapture,
  postHostedBrowserAction,
} from "@/lib/managed/live/agent-chat-hosted-browser";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

export async function handleHostedBrowser(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const browserAction = body.browserAction?.trim() || "status";
  try {
    if (browserAction === "capture") {
      const result = await postHostedBrowserAction({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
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
        sessionId: body.sessionId.trim(),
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
      sessionId: body.sessionId.trim(),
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
