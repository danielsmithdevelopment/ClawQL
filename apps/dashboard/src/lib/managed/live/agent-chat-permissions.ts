/**
 * Journal-backed waiters for parked coding-agent permission requests.
 * Local waiters wake immediately; any instance can decide via the journal.
 * Timeout or missing decision still resolves as reject-once (fail closed).
 */
import { createHash } from "node:crypto";

import type { AcpPermissionOutcome } from "clawql-agents";
import { Effect } from "effect";

import {
  getAgentChatSessionEffect,
  type AgentChatPendingPermission,
} from "@/lib/managed/live/agent-session-journal";

type Waiter = {
  readonly resolve: (outcome: AcpPermissionOutcome) => void;
};

const waiters = new Map<string, Waiter>();

const POLL_MS = 100;

export function permissionArgumentDigest(input: unknown): string {
  const canonical = JSON.stringify(input ?? null);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function isHighTierPermissionPrompt(prompt: string): boolean {
  return /\b(write|edit|delete|rm|bash|shell|exec|apply_patch|create_file|remove)\b/i.test(
    prompt
  );
}

export function outcomeFromDecision(
  decision: "allow-once" | "reject-once"
): AcpPermissionOutcome {
  return { outcome: "selected", optionId: decision };
}

export function decisionFromPending(
  pending: AgentChatPendingPermission | null | undefined
): "allow-once" | "reject-once" | null {
  if (!pending?.decision) return null;
  if (pending.decision === "allow-once" || pending.decision === "reject-once") {
    return pending.decision;
  }
  return null;
}

export async function waitForAgentPermission(input: {
  readonly permissionId: string;
  readonly timeoutMs: number;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
}): Promise<AcpPermissionOutcome> {
  const { permissionId, timeoutMs, orgId, sessionId } = input;
  const env = input.env ?? process.env;
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: AcpPermissionOutcome) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(timeout);
      waiters.delete(permissionId);
      resolve(outcome);
    };

    const timeout = setTimeout(() => {
      finish({ outcome: "selected", optionId: "reject-once" });
    }, Math.max(50, timeoutMs));

    waiters.set(permissionId, {
      resolve: (outcome) => finish(outcome),
    });

    const timer = setInterval(() => {
      void (async () => {
        if (settled || Date.now() > deadline) return;
        try {
          const session = await Effect.runPromise(
            getAgentChatSessionEffect({ id: sessionId, orgId, env })
          );
          const pendingDecision =
            session?.pendingPermission?.id === permissionId
              ? decisionFromPending(session.pendingPermission)
              : null;
          const last =
            session?.lastPermissionDecision?.id === permissionId
              ? session.lastPermissionDecision.decision
              : null;
          const decision = pendingDecision ?? last;
          if (decision) {
            finish(outcomeFromDecision(decision));
          }
        } catch {
          // Keep polling until timeout; fail closed on expiry.
        }
      })();
    }, POLL_MS);
  });
}

export function resolveAgentPermission(
  permissionId: string,
  outcome: AcpPermissionOutcome
): boolean {
  const waiter = waiters.get(permissionId);
  if (!waiter) return false;
  waiter.resolve(outcome);
  return true;
}

/** Test helper: drop in-process waiters as if this process restarted. */
export function clearAgentPermissionWaitersForTests(): void {
  waiters.clear();
}

/**
 * How long a parked permission waits for a person before fail-closed reject-once.
 * Default 30 minutes — long enough for E2 push + a short context switch; still
 * fail-closed. Override with CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS (ms, >= 50).
 */
export function permissionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS ?? "");
  if (Number.isFinite(raw) && raw >= 50) return raw;
  return 30 * 60_000;
}
