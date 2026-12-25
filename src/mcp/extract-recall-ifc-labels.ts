/**
 * BB3: pull IFC labels from note-reading MCP tool results (`memory_recall`,
 * `read_around`) so session taint accumulates after reading a tainted note.
 */

/** Native tools that return vault-note IFC labels in their JSON body. */
export const NOTE_READ_IFC_LABEL_TOOLS = new Set(["memory_recall", "read_around", "search"]);

export function extractRecallIfcLabelsFromToolResult(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return [];
  const first = content[0];
  if (!first || typeof first !== "object") return [];
  const text = (first as { text?: unknown }).text;
  if (typeof text !== "string" || !text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as {
      sessionIfcLabels?: unknown;
      ifcLabels?: unknown;
      hits?: Array<{ meta?: { ifcLabels?: unknown } }>;
    };
    if (Array.isArray(parsed.sessionIfcLabels)) {
      return parsed.sessionIfcLabels.filter(
        (l): l is string => typeof l === "string" && !!l.trim()
      );
    }
    if (Array.isArray(parsed.ifcLabels)) {
      return parsed.ifcLabels.filter((l): l is string => typeof l === "string" && !!l.trim());
    }
    const fromHits: string[] = [];
    for (const h of parsed.hits ?? []) {
      const labels = h?.meta?.ifcLabels;
      if (!Array.isArray(labels)) continue;
      for (const l of labels) {
        if (typeof l === "string" && l.trim()) fromHits.push(l.trim());
      }
    }
    return [...new Set(fromHits)];
  } catch {
    return [];
  }
}
