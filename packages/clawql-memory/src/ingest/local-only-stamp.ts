/**
 * Stamp data:local-only on notes saved from a local-only thread or from
 * ingested text that used local-only document text.
 */
import {
  DATA_LOCAL_ONLY_LABEL,
  decryptAgentSessionThread,
  destinationFromAiProvider,
  getMcpRequestContext,
  loadDocumentDataPolicyEffect,
  orgIdFromStatePath,
  parseAgentSessionIndex,
  readJsonObjectFile,
  resolveDocumentDataPolicyPathEffect,
  resolveStateHome,
  shouldUsePostgresJsonState,
  threadUsedLocalOnlyDocumentText,
} from "clawql-core";
import { Effect } from "effect";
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
    if (shouldUsePostgresJsonState(journalPath)) {
      const ids = parseAgentSessionIndex(await readJsonObjectFile(journalPath));
      if (!ids.includes(id)) return false;
      const row = await readJsonObjectFile(
        join(dirname(journalPath), "agent-sessions", `${id}.json`)
      );
      if (!row) return false;
      const orgId = orgIdFromStatePath(journalPath, resolveStateHome());
      const session = decryptAgentSessionThread(row, orgId);
      return session.localOnly === true;
    }
    const parsed = await readJsonObjectFile(journalPath);
    const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    return sessions.some((session) => {
      if (!session || typeof session !== "object") return false;
      const row = session as { id?: string; localOnly?: boolean };
      return row.id === id && row.localOnly === true;
    });
  } catch (cause) {
    if (cause instanceof Error && /state database unavailable/i.test(cause.message)) {
      throw cause;
    }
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
