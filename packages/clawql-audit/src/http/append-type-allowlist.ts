/**
 * Types that may be written via the audit HTTP API (`POST /entries`).
 * Privileged types (human decisions, dialect repair) are process/CLI only.
 */

import { Effect } from "effect";
import { AuditError } from "../errors.js";
import { WORM_HASH_DIALECT_REPAIRED } from "../chain-verify.js";

/** Explicitly forbidden even if they appear in the WORMEntryType union. */
export const WORM_HTTP_APPEND_FORBIDDEN_TYPES: ReadonlySet<string> = new Set([
  "HUMAN_APPROVAL",
  "HUMAN_REJECTION",
  WORM_HASH_DIALECT_REPAIRED,
]);

/**
 * Closed allowlist for HTTP append. Unknown strings (open `| (string & {})` on
 * WORMEntryType) are refused — only these agent/system event types may be posted.
 */
export const WORM_HTTP_APPEND_ALLOWED_TYPES: ReadonlySet<string> = new Set([
  "SESSION_START",
  "SESSION_END",
  "INFERENCE_CALL",
  "INFERENCE_RESULT",
  "TOOL_CALL_ATTEMPT",
  "TOOL_CALL_RESULT",
  "PANGUARD_DENY",
  "PANGUARD_ALLOW",
  "BUDGET_EXHAUSTED",
  "BUDGET_WARNING",
  "AGENT_ACTION",
  "AGENT_OBSERVATION",
  "AGENT_DELEGATION",
  "AGENT_DELEGATION_RESULT",
  "HERMES_SKILL_QUERY",
  "HERMES_SKILL_UPDATE",
  "CRON_TRIGGER",
  "CLINE_FILE_WRITE_ATTEMPT",
  "CLINE_FILE_WRITE_RESULT",
  "CLINE_TERMINAL_EXEC_ATTEMPT",
  "CLINE_TERMINAL_EXEC_RESULT",
  "CLINE_SESSION_START",
  "CLINE_SESSION_END",
  "OPENHANDS_ACTION",
  "OPENHANDS_OBSERVATION",
  "REASONING_CAPTURED_PLAINTEXT",
  "REASONING_CAPTURED_ENCRYPTED",
  "HUMAN_DECISION_REQUESTED",
  "BENCHMARK_TASK",
  "SUSPICIOUS_MEMORY_CONTENT",
  "AGENT_SUBSTRATE_SESSION_CREATED",
  "AGENT_SUBSTRATE_SESSION_SUSPENDED",
  "AGENT_SUBSTRATE_SESSION_RESUMED",
  "AGENT_SUBSTRATE_SESSION_TERMINATED",
  "AGENT_SUBSTRATE_EXEC_COMPLETED",
  "FAST_DECISION_ATTEMPTED",
  "FAST_DECISION_ABOVE_THRESHOLD",
  "FAST_DECISION_BELOW_THRESHOLD_FALLBACK",
  "SKILL_FAST_PATH_EXECUTED",
  "SKILL_FAST_PATH_REJECTED_STALE_SKILL",
  "ONTOLOGY_STANDARD_TERM_USED",
  "ONTOLOGY_NOVEL_FIELD_FALLBACK",
  "SGDOP_PREFILTER_APPLIED",
  "SGDOP_CANDIDATE_INCLUDED",
  "PRE_COMPACTION_CACHE_CHECK_RUN",
  "PRE_COMPACTION_CACHE_ITEM_WRITTEN",
  "CAPABILITY_WRITE_INTERCEPTED",
  "SLOW_PATH_COMPLETED_NO_NEW_CAPABILITY",
  "PROMOTION_PROPOSED",
  "PROMOTION_ACCEPTED",
  "PROMOTION_REJECTED",
  "SESSION_CATALOG_REBOUND",
  "SESSION_SCOPE_WIDENED",
]);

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
          reason: `POST /entries refuses unknown or disallowed type ${type}`,
        })
      );
    }
  });
