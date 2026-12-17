/**
 * In-process waiters for parked coding-agent permission requests.
 * Journal is the durable record. A missing waiter still records the decision.
 */
import type { AcpPermissionOutcome } from "clawql-agents";

type Waiter = {
  readonly resolve: (outcome: AcpPermissionOutcome) => void;
};

const waiters = new Map<string, Waiter>();

export function waitForAgentPermission(
  permissionId: string,
  timeoutMs: number,
): Promise<AcpPermissionOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(permissionId);
      resolve({ outcome: "selected", optionId: "reject-once" });
    }, timeoutMs);
    waiters.set(permissionId, {
      resolve: (outcome) => {
        clearTimeout(timer);
        waiters.delete(permissionId);
        resolve(outcome);
      },
    });
  });
}

export function resolveAgentPermission(
  permissionId: string,
  outcome: AcpPermissionOutcome,
): boolean {
  const waiter = waiters.get(permissionId);
  if (!waiter) return false;
  waiter.resolve(outcome);
  return true;
}

export function permissionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS ?? "");
  if (Number.isFinite(raw) && raw >= 50) return raw;
  return 5 * 60_000;
}
