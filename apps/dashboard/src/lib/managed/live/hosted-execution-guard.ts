/**
 * Hosted Ontologiql servers never run customer code.
 * The guard is on exactly when managed multi-tenant mode is on.
 * No environment variable, setting, or parameter can turn it off.
 */
import { Data, Effect } from "effect";

import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";

export const HOSTED_EXECUTION_BLOCKED_CODE = "hosted_execution_blocked";

export const HOSTED_EXECUTION_BLOCKED_MESSAGE =
  "Connect your computer to run code. Ontologiql's servers never run it.";

export const HOSTED_CODING_AGENT_UNAVAILABLE_REASON = "Connect your computer to use coding agents.";

export class HostedExecutionBlockedError extends Data.TaggedError("HostedExecutionBlockedError")<{
  readonly operation: string;
}> {
  override get message(): string {
    return HOSTED_EXECUTION_BLOCKED_MESSAGE;
  }
}

export function isHostedExecutionBlocked(env: NodeJS.ProcessEnv): boolean {
  return Effect.runSync(isManagedMultiTenantModeEffect(env));
}

export function assertHostExecutionAllowed(operation: string, env: NodeJS.ProcessEnv): void {
  if (isHostedExecutionBlocked(env)) {
    throw new HostedExecutionBlockedError({ operation });
  }
}

export function isHostedExecutionBlockedError(
  error: unknown
): error is HostedExecutionBlockedError {
  return (
    error instanceof HostedExecutionBlockedError ||
    (typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      (error as { _tag?: unknown })._tag === "HostedExecutionBlockedError")
  );
}

export function hostedExecutionBlockedBody(): {
  readonly error: string;
  readonly code: typeof HOSTED_EXECUTION_BLOCKED_CODE;
} {
  return {
    error: HOSTED_EXECUTION_BLOCKED_MESSAGE,
    code: HOSTED_EXECUTION_BLOCKED_CODE,
  };
}
