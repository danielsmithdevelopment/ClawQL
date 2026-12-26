/**
 * Keyword search over vault notes for MCP `search`. Applies decideDocumentRelease.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  DOCUMENT_AI_PROVIDER_UNSET_MESSAGE,
  DOCUMENT_LOCAL_ONLY_MESSAGE,
  decideDocumentRelease,
  destinationFromAiProvider,
  getMcpRequestContext,
  isDocumentNote,
  loadDocumentDataPolicyEffect,
} from "clawql-core";
import { Effect } from "effect";

import { readIfcLabelsFromMarkdown } from "../edit/ifc-note-labels.js";
import { getObsidianVaultPath } from "../vault/config.js";
import { listVaultMarkdownRelPaths } from "../vault/slug-index.js";
import { keywordScore } from "./recall.js";
import type { DocumentReleaseFilterMeta } from "./document-release.js";
import { canReadNoteMarkdown, requesterUserIdFromMcpContext } from "../visibility/can-read-note.js";
import { markReturnedPrivateNotes } from "../visibility/private-thread.js";

export type VaultNoteSearchHit = {
  readonly kind: "note";
  readonly path: string;
  readonly snippet: string;
  readonly score: number;
  readonly ifcLabels?: readonly string[];
};

export async function searchVaultNotesForMcp(input: {
  readonly query: string;
  readonly limit?: number;
}): Promise<{ notes: VaultNoteSearchHit[] } & DocumentReleaseFilterMeta> {
  const vault = getObsidianVaultPath();
  if (!vault) return { notes: [], withheld: 0 };
  const ctx = getMcpRequestContext();
  const destination = destinationFromAiProvider(ctx?.aiProvider);
  const policy = await Effect.runPromise(
    loadDocumentDataPolicyEffect({ orgId: ctx?.orgId ?? ctx?.tenantId })
  );
  const rels = await listVaultMarkdownRelPaths(vault, "", 500);
  const scored: VaultNoteSearchHit[] = [];
  for (const rel of rels) {
    let text: string;
    try {
      text = await readFile(join(vault, rel), "utf8");
    } catch {
      continue;
    }
    const { isSharedCatalogPath, redactCatalogMarkdownForRequester } =
      await import("../visibility/catalog-redact.js");
    if (isSharedCatalogPath(rel)) {
      text = await redactCatalogMarkdownForRequester({ vault, markdown: text });
    } else if (!canReadNoteMarkdown(text, requesterUserIdFromMcpContext())) {
      continue;
    }
    const score = keywordScore(input.query, text);
    if (score <= 0) continue;
    const labels = readIfcLabelsFromMarkdown(text);
    scored.push({
      kind: "note",
      path: rel,
      snippet: text.replace(/\s+/g, " ").trim().slice(0, 220),
      score,
      ...(labels.length > 0 ? { ifcLabels: labels } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const limit = Math.max(1, Math.min(input.limit ?? 5, 20));
  const notes: VaultNoteSearchHit[] = [];
  let withheld = 0;
  let lastReason = "local_only";
  for (const hit of scored) {
    if (notes.length >= limit && withheld === 0) break;
    const labels = hit.ifcLabels ?? [];
    const decision = decideDocumentRelease({
      policy,
      labels,
      isDocument: isDocumentNote({ path: hit.path, labels }),
      destination,
    });
    if (!decision.release) {
      withheld += 1;
      lastReason = decision.reason;
      continue;
    }
    if (notes.length < limit) notes.push(hit);
  }
  await markReturnedPrivateNotes({
    vault,
    notes: await Promise.all(
      notes.map(async (hit) => {
        try {
          return { markdown: await readFile(join(vault, hit.path), "utf8") };
        } catch {
          return { markdown: hit.snippet };
        }
      })
    ),
  });
  const aiProviderUnset = destination.kind === "third-party" && !destination.provider;
  if (withheld === 0) return { notes, withheld: 0 };
  return {
    notes,
    withheld,
    withheldReason: aiProviderUnset
      ? DOCUMENT_AI_PROVIDER_UNSET_MESSAGE
      : lastReason === "local_only"
        ? DOCUMENT_LOCAL_ONLY_MESSAGE
        : `Documents were withheld (${lastReason}).`,
    ...(aiProviderUnset ? { withheldSetting: "aiProvider" } : {}),
  };
}
