/**
 * BB3: pull IFC labels from a memory_recall MCP tool result so session taint
 * accumulates after recalling a tainted note.
 */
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
      hits?: Array<{ meta?: { ifcLabels?: unknown } }>;
    };
    if (Array.isArray(parsed.sessionIfcLabels)) {
      return parsed.sessionIfcLabels.filter(
        (l): l is string => typeof l === "string" && !!l.trim()
      );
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
