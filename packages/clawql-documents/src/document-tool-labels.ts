/**
 * Stamp document-tool output with source:document-tool, and data:local-only
 * when the source document was local-only.
 */
import {
  DATA_LOCAL_ONLY_LABEL,
  DOCUMENT_TOOL_LABEL,
  destinationFromAiProvider,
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
  const destination = destinationFromAiProvider(ctx?.aiProvider);
  const localOnly =
    sourceLabels.some((label) => label.trim().toLowerCase() === DATA_LOCAL_ONLY_LABEL) ||
    threadUsedLocalOnlyDocumentText({ texts: [sourceText], policy, destination }) ||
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

export function stampDocumentToolResultEffect<T extends { ok: boolean }>(
  result: T,
  sourceText: string
): Effect.Effect<T & DocumentToolLabeled, Error> {
  if (!result.ok) return Effect.succeed(result);
  return documentToolLabelsEffect(sourceText).pipe(
    Effect.map((ifcLabels) => ({ ...result, ifcLabels }))
  );
}

export async function stampDocumentToolResult<T extends { ok: boolean }>(
  result: T,
  sourceText: string
): Promise<T & DocumentToolLabeled> {
  return Effect.runPromise(stampDocumentToolResultEffect(result, sourceText));
}
