/**
 * Extract a human-readable message from an Effect Exit Failure.
 * Effect 4 stores Fail errors under `cause.failures[0].error`, not `cause.failure`.
 */
export function effectExitFailureMessage(
  exit: { readonly _tag: "Failure"; readonly cause: unknown },
  fallback = "failed"
): string {
  const c = exit.cause as {
    failures?: ReadonlyArray<{ error?: unknown }>;
    failure?: { message?: string };
    message?: string;
  };
  if (c && typeof c === "object") {
    const first = c.failures?.[0]?.error;
    if (first instanceof Error && first.message) return first.message;
    if (typeof first === "string" && first.trim()) return first;
    if (first && typeof first === "object" && "message" in first) {
      const m = (first as { message?: unknown }).message;
      if (typeof m === "string" && m.trim()) return m;
    }
    if (typeof c.failure?.message === "string") return c.failure.message;
    if (typeof c.message === "string") return c.message;
    const s = String(c);
    if (s && s !== "[object Object]") return s;
  }
  return fallback;
}
