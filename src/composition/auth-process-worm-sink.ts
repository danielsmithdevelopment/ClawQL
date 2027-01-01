/**
 * Host wiring: auth SQLite WORM + optional clawql-audit process trail dual-write.
 *
 * `clawql-audit` is dynamic-imported only when WORM is on.
 */

import { isWormEnabled } from "clawql-audit/enabled";
import {
  authEventSinkFromPromise,
  composeAuthEventSinks,
  createAuthEventSinkFromEnv,
  type AuthEvent,
  type AuthEventSink,
} from "clawql-auth/gateway";

import { processWormEnabledFromEnv } from "./worm-enabled.js";

/**
 * One entry per request, or caused by anyone without a valid token. They stay in the sign-in log
 * only: every tool call waits for the WORM trail, so a flood of them would hold up all calls.
 * The record of a tool call names the key that was used.
 */
const ONLY_IN_SIGN_IN_LOG: ReadonlySet<AuthEvent["type"]> = new Set([
  "API_KEY_USED",
  "API_KEY_INVALID",
  "MCP_TOKEN_VALIDATION_FAILED",
]);

/** Auth audit sink for MCP OAuth / ID-JAG — composes process WORM when enabled. */
export function resolveHostAuthEventSink(env: NodeJS.ProcessEnv = process.env): AuthEventSink {
  const primary = createAuthEventSinkFromEnv(env);
  if (!isWormEnabled(env) || !processWormEnabledFromEnv(env)) return primary;
  let sinkPromise: Promise<(event: AuthEvent) => Promise<void>> | undefined;
  return composeAuthEventSinks(
    primary,
    authEventSinkFromPromise(async (event) => {
      if (ONLY_IN_SIGN_IN_LOG.has(event.type)) return;
      sinkPromise ??= import("clawql-audit").then((m) => m.createAuthEventWormSink());
      const sink = await sinkPromise;
      await sink(event);
    })
  );
}
