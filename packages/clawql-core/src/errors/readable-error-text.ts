/**
 * Human-readable failure text.
 *
 * Effect tagged errors and several ClawQL errors keep the text on `reason`
 * and leave `message` empty. Readers that use `.message` alone surface a blank
 * failure. Walk `reason`, then a non-empty `message`, then `cause`.
 */
export function readableErrorText(
  error: unknown,
  fallback = "The operation failed without an error message."
): string {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const reason = (current as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason.trim()) return reason.trim();
    const message = (current as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
    current =
      (current as { cause?: unknown }).cause ?? (current as { error?: unknown }).error ?? null;
  }
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}
