import { createHash } from "node:crypto";
import { isRestrictedDocumentLabel, labelsFromNoteText } from "clawql-core";
import type { ChatMessage } from "../gateway.js";

const PRIVATE_VISIBILITY_RE =
  /(?:^\s*visibility\s*:\s*["']?private["']?\s*$|"visibility"\s*:\s*"private"|\bclawql:private\b|\bvisibility:private\b)/im;
const LOCAL_ONLY_MARKER_RE =
  /(?:\bdata:local-only\b|\bclawql:local-only\b|^\s*documents\s*:\s*["']?local_only["']?\s*$|"documents"\s*:\s*"local_only")/im;

export function buildCacheSignatureText(messages: ChatMessage[]): string {
  return messages.map((m) => `${m.role}:${m.content}`).join("\n");
}

export function hashSystemPrompt(messages: ChatMessage[]): string {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  return createHash("sha256").update(system, "utf8").digest("hex");
}

/**
 * Detect structured private or local-only markers inside prompt/memory messages
 * so sensitive turns never read from or write to semantic cache.
 */
export function messagesContainPrivateOrLocalOnlyContent(
  messages: readonly ChatMessage[]
): boolean {
  for (const message of messages) {
    const text = typeof message.content === "string" ? message.content : "";
    if (!text) continue;
    if (PRIVATE_VISIBILITY_RE.test(text) || LOCAL_ONLY_MARKER_RE.test(text)) {
      return true;
    }
    const labels = labelsFromNoteText(text);
    for (const label of labels) {
      const normalized = label.trim().toLowerCase();
      if (
        isRestrictedDocumentLabel(normalized) ||
        normalized === "private" ||
        normalized === "visibility:private"
      ) {
        return true;
      }
    }
  }
  return false;
}
