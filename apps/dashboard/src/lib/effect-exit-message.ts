import { readableErrorText } from "clawql-core";

/**
 * Extract a human-readable message from an Effect Exit Failure.
 * Effect 4 stores Fail reasons on `cause.reasons`; older shapes used
 * `cause.failures[0].error`.
 */
export function firstEffectFailureError(cause: unknown): unknown {
  if (!cause || typeof cause !== "object") return undefined;
  const c = cause as {
    failures?: ReadonlyArray<{ error?: unknown }>;
    reasons?: ReadonlyArray<{ error?: unknown; _tag?: string }>;
  };
  const fromFailures = c.failures?.[0]?.error;
  if (fromFailures !== undefined) return fromFailures;
  const failReason = c.reasons?.find(
    (row) => row && (row.error !== undefined || row._tag === "Fail")
  );
  return failReason?.error;
}

/**
 * Fail nodes from older `failures` bags and Effect 4 `reasons`.
 * Callers that must inspect every payload (not only the first) use this
 * instead of reading cause shape themselves.
 */
export function effectCauseFailNodes(cause: unknown): unknown[] {
  if (!cause || typeof cause !== "object") return [];
  const c = cause as {
    failures?: unknown;
    reasons?: unknown;
  };
  const out: unknown[] = [];
  if (Array.isArray(c.failures)) out.push(...c.failures);
  if (Array.isArray(c.reasons)) out.push(...c.reasons);
  return out;
}

export function effectExitFailureMessage(
  exit: { readonly _tag: "Failure"; readonly cause: unknown },
  fallback = "failed"
): string {
  const c = exit.cause as {
    failure?: { message?: string };
    message?: string;
  };
  const first = firstEffectFailureError(exit.cause);
  if (first !== undefined) {
    const text = readableErrorText(first, "");
    if (text) return text;
  }
  if (c && typeof c === "object") {
    const fromFailure = readableErrorText(c.failure, "");
    if (fromFailure) return fromFailure;
    const fromCause = readableErrorText(c, "");
    if (fromCause) return fromCause;
  }
  return fallback;
}
