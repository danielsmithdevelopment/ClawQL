import type { AcpSessionUpdate } from "./types.js";

const MAX_REFUSAL_CHARS = 8_000;

function textParts(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object" || depth > 3) return [];
  if (Array.isArray(value)) return value.flatMap((item) => textParts(item, depth + 1));
  const row = value as { text?: unknown; content?: unknown };
  return [
    ...(typeof row.text === "string" ? [row.text] : []),
    ...(row.content === undefined ? [] : textParts(row.content, depth + 1)),
  ];
}

/**
 * Text of a gateway refusal inside a tool update, or null.
 *
 * Agents report a tool result as a list of content blocks, or as `rawOutput`.
 * Only a refusal is returned. Other results can hold the customer's file
 * contents, which must not be sent on just because the agent printed them.
 */
export function gatewayRefusalText(update: AcpSessionUpdate): string | null {
  for (const text of [...textParts(update.content), ...textParts(update.rawOutput)]) {
    if (
      text.length <= MAX_REFUSAL_CHARS &&
      /"ok"\s*:\s*false/.test(text) &&
      /"mechanism"\s*:\s*"[^"]+"/.test(text) &&
      /"toolName"\s*:\s*"[^"]+"/.test(text)
    ) {
      return text;
    }
  }
  return null;
}
