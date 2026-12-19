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
  if (first instanceof Error && first.message) return first.message;
  if (typeof first === "string" && first.trim()) return first;
  if (first && typeof first === "object" && "message" in first) {
    const m = (first as { message?: unknown }).message;
    if (typeof m === "string" && m.trim()) return m;
  }
  if (c && typeof c === "object") {
    if (typeof c.failure?.message === "string") return c.failure.message;
    if (typeof c.message === "string") return c.message;
    const s = String(c);
    if (s && s !== "[object Object]") return s;
  }
  return fallback;
}
