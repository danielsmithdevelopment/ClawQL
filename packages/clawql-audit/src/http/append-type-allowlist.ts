/**
 * Types that may be written via the audit HTTP API (`POST /entries`).
 * S2: only external-harness event types (Cline, OpenHands, agent events).
 * Privileged / in-process types (approvals, Panguard, promotions, inference, …)
 * remain process/CLI only.
 */

import { Effect } from "effect";
import { AuditError } from "../errors.js";
import { WORM_HASH_DIALECT_REPAIRED } from "../chain-verify.js";
import { WORM_DIALECT_FIXED } from "../repair-dialect.js";

/** Explicitly forbidden even if they appear in the WORMEntryType union. */
export const WORM_HTTP_APPEND_FORBIDDEN_TYPES: ReadonlySet<string> = new Set([
  "HUMAN_APPROVAL",
  "HUMAN_REJECTION",
  "HUMAN_BLOCK_LIFTED",
  WORM_HASH_DIALECT_REPAIRED,
  WORM_DIALECT_FIXED,
]);

/**
 * Closed allowlist for HTTP append — external harness surfaces only (S2).
 * Unknown strings are refused.
 */
export const WORM_HTTP_APPEND_ALLOWED_TYPES: ReadonlySet<string> = new Set([
  "AGENT_ACTION",
  "AGENT_OBSERVATION",
  "AGENT_DELEGATION",
  "AGENT_DELEGATION_RESULT",
  "AGENT_SUBSTRATE_SESSION_CREATED",
  "AGENT_SUBSTRATE_SESSION_SUSPENDED",
  "AGENT_SUBSTRATE_SESSION_RESUMED",
  "AGENT_SUBSTRATE_SESSION_TERMINATED",
  "AGENT_SUBSTRATE_EXEC_COMPLETED",
  "CLINE_FILE_WRITE_ATTEMPT",
  "CLINE_FILE_WRITE_RESULT",
  "CLINE_TERMINAL_EXEC_ATTEMPT",
  "CLINE_TERMINAL_EXEC_RESULT",
  "CLINE_SESSION_START",
  "CLINE_SESSION_END",
  "OPENHANDS_ACTION",
  "OPENHANDS_OBSERVATION",
]);

/** Server-stamped metadata key; HTTP callers cannot choose its value (S2). */
export const WORM_HTTP_APPENDED_VIA = "appendedVia" as const;
export const WORM_HTTP_APPENDED_VIA_VALUE = "http" as const;

export const assertHttpAppendTypeAllowed = (type: unknown): Effect.Effect<void, AuditError> =>
  Effect.gen(function* () {
    if (typeof type !== "string" || !type.trim()) {
      return yield* Effect.fail(new AuditError({ reason: "POST /entries requires a string type" }));
    }
    if (WORM_HTTP_APPEND_FORBIDDEN_TYPES.has(type)) {
      return yield* Effect.fail(
        new AuditError({
          reason: `POST /entries refuses type ${type} (operator/process-only; not via audit API key)`,
        })
      );
    }
    if (!WORM_HTTP_APPEND_ALLOWED_TYPES.has(type)) {
      return yield* Effect.fail(
        new AuditError({
          reason: `POST /entries refuses unknown or disallowed type ${type} (HTTP allowlist is Cline/OpenHands/agent events only)`,
        })
      );
    }
  });

/**
 * Stamp HTTP provenance on append input. Strips any client-supplied `appendedVia`
 * so callers cannot forge process/CLI provenance.
 */
export const stampHttpAppendedVia = (input: {
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}): { metadata: Record<string, unknown>; [key: string]: unknown } => {
  const { appendedVia: _drop, ...restMeta } = (input.metadata ?? {}) as Record<string, unknown>;
  void _drop;
  return {
    ...input,
    metadata: {
      ...restMeta,
      [WORM_HTTP_APPENDED_VIA]: WORM_HTTP_APPENDED_VIA_VALUE,
    },
  };
};
