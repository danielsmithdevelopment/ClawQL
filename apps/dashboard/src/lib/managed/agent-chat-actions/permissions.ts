/** Agent Chat permission POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import {
  isE2eApprovalProof,
  isWebAuthnApprovalProof,
  requireManagedAdminSession,
  sessionCanApprove,
  sessionIsAdmin,
} from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  assertCanAccessAgentChatSessionEffect,
  isAgentChatSessionForbiddenError,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { isHighTierAgentChatPermission } from "@/lib/managed/agent-chat-high-tier";
import {
  issueApproveChallengeEffect,
  originFromRequest,
  refuseHostedPasskeyHost,
  rpIdFromRequest,
  verifyApproveAssertionEffect,
} from "@/lib/managed/approve-webauthn";
import { registerAgentChatAcpAgentEffect } from "@/lib/managed/live/agent-chat-acp-hatch";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import { decideAgentChatPermissionEffect } from "@/lib/managed/live/agent-chat-turn";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";

const AGENT_CHAT_PERMISSION_KIND = "agent_chat_permission";

import type { AgentChatActionContext } from "./types";

export async function handleRegisterAcpAgent(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  const exit = await Effect.runPromiseExit(
    registerAgentChatAcpAgentEffect({
      orgId: admin.session.orgId,
      name: body.acpAgentName ?? "",
      command: body.acpLaunchCommand ?? "",
      actor: admin.session.email || admin.session.userId,
      isAdmin: true,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not register ACP agent") },
      { status: 400 }
    );
  }
  return NextResponse.json({ agent: exit.value, source: "live" });
}

export async function handleApproveChallenge(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.permissionId?.trim()) {
    return NextResponse.json({ error: "permissionId is required" }, { status: 400 });
  }
  const listed = await Effect.runPromise(
    listAgentChatSessionsEffect({ orgId: auth.session.orgId, includeArchived: true })
  );
  const current = listed.find((row) => row.pendingPermission?.id === body.permissionId?.trim());
  const pending = current?.pendingPermission;
  if (!current || !pending) {
    return NextResponse.json({ error: "No parked permission with that id" }, { status: 404 });
  }
  const isHostedRunnerOwner =
    isHostedExecutionBlocked(process.env) &&
    Boolean(current.runnerId?.trim()) &&
    current.createdByUserId?.trim() === auth.session.userId.trim();
  if (!sessionCanApprove(auth.session) && !isHostedRunnerOwner) {
    return NextResponse.json({ error: "Approver role required" }, { status: 403 });
  }
  const access = await Effect.runPromiseExit(
    assertCanAccessAgentChatSessionEffect({
      session: current,
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (access._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(access, "Forbidden") },
      { status: 403 }
    );
  }
  if (
    !isHighTierAgentChatPermission({
      prompt: pending.prompt,
      argumentsJson: pending.argumentsJson,
    })
  ) {
    return NextResponse.json(
      { error: "Passkey challenge is only issued for high-tier Agent Chat permissions" },
      { status: 400 }
    );
  }
  const changeHash = (pending.argumentDigest ?? "").trim();
  if (!changeHash) {
    return NextResponse.json(
      { error: "High-tier permission is missing an argument digest" },
      { status: 400 }
    );
  }
  const refusedHost = refuseHostedPasskeyHost(req);
  if (refusedHost) return refusedHost;
  const exit = await Effect.runPromiseExit(
    issueApproveChallengeEffect({
      userId: auth.session.userId,
      reviewId: pending.id,
      kind: AGENT_CHAT_PERMISSION_KIND,
      decision: "allow-once",
      changeHash,
      rpId: rpIdFromRequest(req),
      orgId: auth.session.orgId,
    })
  );
  if (exit._tag === "Failure") {
    const reason = effectExitFailureMessage(exit);
    const msg = reason.includes("no_passkey")
      ? "Register a passkey before approving"
      : "Could not issue approval challenge";
    return NextResponse.json({ error: msg, detail: reason }, { status: 403 });
  }
  return NextResponse.json({
    options: exit.value.options,
    challenge: exit.value.challenge,
    changeHash,
    argumentDigest: changeHash,
  });
}

export async function handleDecidePermission(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (
    !body.permissionId?.trim() ||
    (body.decision !== "allow-once" && body.decision !== "reject-once")
  ) {
    return NextResponse.json({ error: "permissionId and decision are required" }, { status: 400 });
  }

  const listed = await Effect.runPromise(
    listAgentChatSessionsEffect({ orgId: auth.session.orgId, includeArchived: true })
  );
  const current = listed.find((row) => row.pendingPermission?.id === body.permissionId?.trim());
  const pending = current?.pendingPermission;
  if (!current || !pending) {
    return NextResponse.json({ error: "No parked permission with that id" }, { status: 404 });
  }
  const isHostedRunnerOwner =
    isHostedExecutionBlocked(process.env) &&
    Boolean(current.runnerId?.trim()) &&
    current.createdByUserId?.trim() === auth.session.userId.trim();
  if (!sessionCanApprove(auth.session) && !isHostedRunnerOwner) {
    return NextResponse.json({ error: "Approver role required" }, { status: 403 });
  }
  const access = await Effect.runPromiseExit(
    assertCanAccessAgentChatSessionEffect({
      session: current,
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (access._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(access, "Forbidden") },
      { status: 403 }
    );
  }

  let approvalProofVerified = false;
  if (
    body.decision === "allow-once" &&
    isHighTierAgentChatPermission({
      prompt: pending.prompt,
      argumentsJson: pending.argumentsJson,
    })
  ) {
    const changeHash = (pending.argumentDigest ?? "").trim();
    if (!changeHash) {
      return NextResponse.json(
        { error: "High-tier permission is missing an argument digest" },
        { status: 400 }
      );
    }
    if (isE2eApprovalProof(body.approvalProof)) {
      approvalProofVerified = true;
    } else if (isWebAuthnApprovalProof(body.approvalProof)) {
      const refusedHost = refuseHostedPasskeyHost(req);
      if (refusedHost) return refusedHost;
      const verifyExit = await Effect.runPromiseExit(
        verifyApproveAssertionEffect({
          userId: auth.session.userId,
          reviewId: pending.id,
          kind: AGENT_CHAT_PERMISSION_KIND,
          decision: "allow-once",
          changeHash,
          response: body.approvalProof.response,
          rpId: rpIdFromRequest(req),
          origin: originFromRequest(req),
          orgId: auth.session.orgId,
        })
      );
      if (verifyExit._tag === "Failure") {
        return NextResponse.json(
          { error: "Passkey assertion failed", detail: "webauthn_verify_failed" },
          { status: 403 }
        );
      }
      approvalProofVerified = true;
    } else {
      return NextResponse.json(
        {
          error: "Passkey required — request an approve_challenge and submit a WebAuthn assertion",
        },
        { status: 403 }
      );
    }
  }

  const exit = await Effect.runPromiseExit(
    decideAgentChatPermissionEffect({
      permissionId: body.permissionId.trim(),
      decision: body.decision,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
      argumentDigest: body.argumentDigest ?? pending.argumentDigest,
      approvalProof: isWebAuthnApprovalProof(body.approvalProof)
        ? { method: "webauthn", response: body.approvalProof.response }
        : null,
      approvalProofVerified,
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    if (isAgentChatSessionForbiddenError(first)) {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Forbidden") },
        { status: 403 }
      );
    }
    if (first instanceof RunnerControlError) {
      return NextResponse.json(
        { error: first.message, ...(first.code ? { code: first.code } : {}) },
        { status: first.status }
      );
    }
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Decision failed") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}
