/**
 * Park a coding-agent permission request and wait for a person.
 */
import { Effect } from "effect";

import {
  permissionArgumentDigest,
  permissionTimeoutMs,
  waitForAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import { notifyAgentChatParkedEffect } from "@/lib/managed/live/agent-chat-push";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import { surfaceChildApprovalOnParentEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
} from "@/lib/managed/live/agent-session-journal";

import { permissionPrompt } from "./permissions";
import { audit, saveSession } from "./save";

export async function parkAndWaitForCodingAgentPermission(input: {
  readonly orgId: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly request: { readonly id: unknown; readonly params?: Record<string, unknown> };
}): Promise<Awaited<ReturnType<typeof waitForAgentPermission>>> {
  const permissionId = `perm_${input.sessionId}_${String(input.request.id)}`;
  const parked = await Effect.runPromise(
    getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    })
  );
  if (parked) {
    const prompt = permissionPrompt(input.request.params);
    const parentId = parked.parentSessionId?.trim() || "";
    const audited = await audit(
      input.orgId,
      input.actor,
      "agent_chat.permission_parked",
      parentId ? `${permissionId}; parent=${parentId}; child=${parked.id}` : permissionId,
      "warn",
      input.env
    );
    const wormEntryId = audited?.saved ? audited.id : null;
    const argumentsJson = JSON.stringify(input.request.params ?? null);
    const argumentDigest = permissionArgumentDigest(input.request.params ?? null);
    const withPark = appendAgentChatActivity(parked, "status", "Permission parked", prompt, {
      policyDecision: {
        outcome: "parked",
        ruleId: AGENT_CHAT_RULE.permissionPark,
      },
      wormEntryId,
    });
    const parkedChild = await saveSession(input.orgId, input.env, {
      ...withPark,
      status: "waiting_approval",
      pendingPermission: {
        id: permissionId,
        prompt,
        createdAt: new Date().toISOString(),
        argumentDigest,
        wormEntryId,
        argumentsJson,
        decision: null,
        decidedBy: null,
        decidedAt: null,
      },
      updatedAt: new Date().toISOString(),
    });
    if (parkedChild.parentSessionId) {
      await Effect.runPromise(
        surfaceChildApprovalOnParentEffect({
          orgId: input.orgId,
          child: parkedChild,
          kind: "parked",
          permissionId,
          wormEntryId,
          env: input.env,
        })
      );
    }
    // Track E2: never block the park path on push delivery.
    void Effect.runPromise(
      notifyAgentChatParkedEffect({
        orgId: input.orgId,
        sessionId: input.sessionId,
        permissionId,
        prompt,
        env: input.env,
      })
    );
  }
  const outcome = await waitForAgentPermission({
    permissionId,
    timeoutMs: permissionTimeoutMs(input.env),
    orgId: input.orgId,
    env: input.env,
    sessionId: input.sessionId,
  });
  const after = await Effect.runPromise(
    getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    })
  );
  if (after?.pendingPermission?.id === permissionId) {
    await saveSession(input.orgId, input.env, {
      ...after,
      status: "working",
      pendingPermission: null,
      updatedAt: new Date().toISOString(),
    });
  }
  return outcome;
}
