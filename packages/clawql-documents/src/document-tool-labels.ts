/**
 * Stamp document-tool output with source:document-tool, and data:local-only
 * when the source document was local-only.
 */
import {
  DATA_LOCAL_ONLY_LABEL,
  DOCUMENT_TOOL_LABEL,
  getMcpRequestContext,
  labelsFromNoteText,
  loadDocumentDataPolicyEffect,
  threadUsedLocalOnlyDocumentText,
} from "clawql-core";
import { Effect } from "effect";

export type DocumentToolLabeled = {
  readonly ifcLabels?: string[];
};

async function documentToolLabelsImpl(sourceText: string): Promise<string[]> {
  const labels = new Set<string>([DOCUMENT_TOOL_LABEL]);
  const ctx = getMcpRequestContext();
  const policy = await Effect.runPromise(
    loadDocumentDataPolicyEffect({ orgId: ctx?.orgId ?? ctx?.tenantId })
  );
  const sourceLabels = labelsFromNoteText(sourceText);
  const localOnly =
    sourceLabels.some((label) => label.trim().toLowerCase() === DATA_LOCAL_ONLY_LABEL) ||
    threadUsedLocalOnlyDocumentText({ texts: [sourceText], policy }) ||
    policy.documents !== "cloud_allowed";
  if (localOnly) labels.add(DATA_LOCAL_ONLY_LABEL);
  return [...labels];
}

export function documentToolLabelsEffect(sourceText: string): Effect.Effect<string[], Error> {
  return Effect.tryPromise({
    try: () => documentToolLabelsImpl(sourceText),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export async function stampDocumentToolResult<T extends { ok: boolean }>(
  result: T,
  sourceText: string
): Promise<T & DocumentToolLabeled> {
  if (!result.ok) return result;
  const ifcLabels = await Effect.runPromise(documentToolLabelsEffect(sourceText));
  return { ...result, ifcLabels };
}
