/**
 * Stamp data:local-only on notes saved from a local-only thread or from
 * ingested text that used local-only document text.
 */
import {
  DATA_LOCAL_ONLY_LABEL,
  destinationFromAiProvider,
  getMcpRequestContext,
  loadDocumentDataPolicyEffect,
  resolveDocumentDataPolicyPathEffect,
  threadUsedLocalOnlyDocumentText,
} from "clawql-core";
import { Effect } from "effect";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { stampIfcLabelsOnMarkdown } from "../edit/ifc-note-labels.js";
import { readVaultTextFile, writeVaultTextFileAtomic } from "../vault/utils.js";
import type { MemoryIngestInput } from "./ingest.js";

function ingestTexts(input: MemoryIngestInput): string[] {
  const outputs = Array.isArray(input.toolOutputs)
    ? input.toolOutputs
    : input.toolOutputs
      ? [input.toolOutputs]
      : [];
  return [input.insights, input.conversation, input.description, ...outputs].filter(
    (text): text is string => typeof text === "string" && text.trim().length > 0
  );
}

async function sessionIsLocalOnly(sessionId: string | undefined): Promise<boolean> {
  const id = sessionId?.trim();
  if (!id) return false;
  const ctx = getMcpRequestContext();
  const policyPath = await Effect.runPromise(
    resolveDocumentDataPolicyPathEffect({ orgId: ctx?.orgId ?? ctx?.tenantId })
  );
  if (!policyPath) return false;
  const journalPath = join(dirname(policyPath), "agent-sessions.json");
  try {
    const parsed = JSON.parse(await readFile(journalPath, "utf8")) as {
      sessions?: Array<{ id?: string; localOnly?: boolean }>;
    };
    return (
      parsed.sessions?.some((session) => session.id === id && session.localOnly === true) === true
    );
  } catch {
    return false;
  }
}

async function stampLocalOnlyOnIngestedNoteImpl(
  vault: string,
  rel: string,
  input: MemoryIngestInput
): Promise<void> {
  if (!rel.endsWith(".md")) return;
  const ctx = getMcpRequestContext();
  const policy = await Effect.runPromise(
    loadDocumentDataPolicyEffect({ orgId: ctx?.orgId ?? ctx?.tenantId })
  );
  const fromSession = await sessionIsLocalOnly(input.sessionId);
  const fromText = threadUsedLocalOnlyDocumentText({
    texts: ingestTexts(input),
    policy,
    destination: destinationFromAiProvider(ctx?.aiProvider),
  });
  if (!fromSession && !fromText) return;
  const markdown = await readVaultTextFile(vault, rel);
  const stamped = await stampIfcLabelsOnMarkdown(markdown, [DATA_LOCAL_ONLY_LABEL]);
  if (stamped !== markdown) {
    await writeVaultTextFileAtomic(vault, rel, stamped);
  }
}

export function stampLocalOnlyOnIngestedNoteEffect(
  vault: string,
  rel: string,
  input: MemoryIngestInput
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => stampLocalOnlyOnIngestedNoteImpl(vault, rel, input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link stampLocalOnlyOnIngestedNoteEffect}. */
export async function stampLocalOnlyOnIngestedNote(
  vault: string,
  rel: string,
  input: MemoryIngestInput
): Promise<void> {
  return Effect.runPromise(stampLocalOnlyOnIngestedNoteEffect(vault, rel, input));
}
