/**
 * Apply decideDocumentRelease to vault note reads. Provider comes only from
 * verified MCP request claims.
 */
import {
  DATA_LOCAL_ONLY_LABEL,
  DOCUMENT_AI_PROVIDER_UNSET_MESSAGE,
  DOCUMENT_LOCAL_ONLY_MESSAGE,
  decideDocumentRelease,
  destinationFromAiProvider,
  getMcpRequestContext,
  isDocumentNote,
  loadDocumentDataPolicyEffect,
  type DocumentReleaseDecision,
} from "clawql-core";
import { Effect } from "effect";

import { readIfcLabelsFromMarkdown } from "../edit/ifc-note-labels.js";
import { getObsidianVaultPath } from "../vault/config.js";
import { listVaultMarkdownRelPaths } from "../vault/slug-index.js";
import { readVaultTextFile } from "../vault/utils.js";
import type { MemoryRecallResult, RecallHit } from "./recall.js";
import type { NormalizedRecallHit } from "./recall-sources.js";
import type { ReadAroundResult } from "./read-around.js";
import type { OkfIndexSurvey } from "./index-survey.js";

export type DocumentReleaseFilterMeta = {
  readonly withheld: number;
  readonly withheldReason?: string;
  readonly withheldSetting?: string;
};

function labelsFromHit(hit: {
  ifcLabels?: readonly string[];
  meta?: { ifcLabels?: unknown };
}): string[] {
  if (hit.ifcLabels?.length) return [...hit.ifcLabels];
  const meta = hit.meta?.ifcLabels;
  if (!Array.isArray(meta)) return [];
  return meta.filter((l): l is string => typeof l === "string" && !!l.trim());
}

function decideNote(input: {
  readonly path?: string;
  readonly labels: readonly string[];
  readonly policy: Awaited<ReturnType<typeof loadPolicy>>;
  readonly destination: ReturnType<typeof destinationFromAiProvider>;
}): DocumentReleaseDecision {
  return decideDocumentRelease({
    policy: input.policy,
    labels: input.labels,
    isDocument: isDocumentNote({ path: input.path, labels: input.labels }),
    destination: input.destination,
  });
}

async function loadPolicy() {
  const ctx = getMcpRequestContext();
  return Effect.runPromise(
    loadDocumentDataPolicyEffect({
      orgId: ctx?.orgId ?? ctx?.tenantId,
    })
  );
}

function withheldCopy(input: {
  readonly reason: string;
  readonly aiProviderUnset: boolean;
}): Pick<DocumentReleaseFilterMeta, "withheldReason" | "withheldSetting"> {
  if (input.aiProviderUnset) {
    return {
      withheldReason: DOCUMENT_AI_PROVIDER_UNSET_MESSAGE,
      withheldSetting: "aiProvider",
    };
  }
  if (input.reason === "local_only") {
    return { withheldReason: DOCUMENT_LOCAL_ONLY_MESSAGE };
  }
  return { withheldReason: `Documents were withheld (${input.reason}).` };
}

export async function filterMemoryRecallResult(
  result: MemoryRecallResult
): Promise<MemoryRecallResult & DocumentReleaseFilterMeta> {
  if (!result.ok) return { ...result, withheld: 0 };
  const ctx = getMcpRequestContext();
  const destination = destinationFromAiProvider(ctx?.aiProvider);
  const policy = await loadPolicy();
  const aiProviderUnset = destination.kind === "third-party" && !destination.provider;

  const refused = new Map<string, string>();
  const noteAllowed = (path: string | undefined, labels: readonly string[]): boolean =>
    decideNote({ path, labels, policy, destination }).release;
  const allowed = (path: string | undefined, labels: readonly string[]): boolean => {
    const decision = decideNote({ path, labels, policy, destination });
    if (decision.release) return true;
    refused.set(path ?? `anon:${refused.size}`, decision.reason);
    return false;
  };

  const results = (result.results ?? []).filter((hit: RecallHit) =>
    allowed(hit.path, hit.ifcLabels ?? [])
  );
  const hits = (result.hits ?? []).filter((hit: NormalizedRecallHit) =>
    allowed(hit.path, labelsFromHit(hit))
  );
  const withheld = refused.size;
  const lastReason = [...refused.values()][0] ?? "local_only";
  const sessionIfcLabels = [
    ...new Set(
      results.flatMap((h) => h.ifcLabels ?? []).concat(hits.flatMap((h) => labelsFromHit(h)))
    ),
  ];
  if (
    destination.kind === "org-computer" &&
    results.some((h) => isDocumentNote({ path: h.path, labels: h.ifcLabels ?? [] }))
  ) {
    sessionIfcLabels.push(DATA_LOCAL_ONLY_LABEL);
  }

  const meta = withheld > 0 ? withheldCopy({ reason: lastReason, aiProviderUnset }) : {};
  const indexSurvey = result.indexSurvey
    ? await filterIndexSurveyForDocumentRelease(result.indexSurvey, {
        allowed: noteAllowed,
      })
    : result.indexSurvey;
  return {
    ...result,
    results,
    hits,
    ...(indexSurvey ? { indexSurvey } : {}),
    ...(sessionIfcLabels.length > 0 ? { sessionIfcLabels } : { sessionIfcLabels: undefined }),
    withheld,
    ...meta,
  };
}

async function labelsForSurveyPath(path: string | undefined): Promise<string[]> {
  if (!path) return [];
  const vault = getObsidianVaultPath();
  if (!vault) return [];
  try {
    const markdown = await readVaultTextFile(vault, path);
    return readIfcLabelsFromMarkdown(markdown);
  } catch {
    return [];
  }
}

function titleFromMarkdown(markdown: string, path: string): string {
  const match = markdown.match(/^title:\s*(.+)$/m);
  if (match?.[1]) return match[1].replace(/^["']|["']$/g, "").trim();
  const base = path.replace(/\\/g, "/").split("/").pop() ?? path;
  return base.replace(/\.md$/i, "");
}

async function notesNamedByTitle(
  title: string
): Promise<Array<{ path: string; labels: string[] }>> {
  const vault = getObsidianVaultPath();
  const want = title.trim().toLowerCase();
  if (!vault || !want) return [];
  const matches: Array<{ path: string; labels: string[] }> = [];
  for (const path of await listVaultMarkdownRelPaths(vault, "", 0)) {
    try {
      const markdown = await readVaultTextFile(vault, path);
      if (titleFromMarkdown(markdown, path).toLowerCase() !== want) continue;
      matches.push({ path, labels: readIfcLabelsFromMarkdown(markdown) });
    } catch {
      // Skip unreadable notes; a missing match is handled by the caller.
    }
  }
  return matches;
}

async function surveyRowAllowed(
  row: { readonly path?: string; readonly title: string },
  allowed: (path: string | undefined, labels: readonly string[]) => boolean
): Promise<boolean> {
  if (row.path) {
    const labels = await labelsForSurveyPath(row.path);
    return allowed(row.path, labels);
  }
  const matches = await notesNamedByTitle(row.title);
  if (matches.length === 0) return true;
  return matches.every((match) => allowed(match.path, match.labels));
}

/** Drop survey titles and paths the current document policy would withhold. */
export async function filterIndexSurveyForDocumentRelease(
  survey: OkfIndexSurvey,
  input: {
    readonly allowed: (path: string | undefined, labels: readonly string[]) => boolean;
  }
): Promise<OkfIndexSurvey> {
  const catalogHits = [];
  for (const hit of survey.catalogHits) {
    if (await surveyRowAllowed(hit, input.allowed)) catalogHits.push(hit);
  }
  const recentLog = [];
  for (const entry of survey.recentLog) {
    if (await surveyRowAllowed(entry, input.allowed)) recentLog.push(entry);
  }
  return { ...survey, catalogHits, recentLog };
}

export async function filterReadAroundResult(
  result: ReadAroundResult,
  markdown?: string
): Promise<ReadAroundResult & DocumentReleaseFilterMeta> {
  if (!result.ok) return { ...result, withheld: 0 };
  const ctx = getMcpRequestContext();
  const destination = destinationFromAiProvider(ctx?.aiProvider);
  const policy = await loadPolicy();
  const labels = result.ifcLabels ?? (markdown ? readIfcLabelsFromMarkdown(markdown) : []);
  const decision = decideNote({
    path: result.path,
    labels,
    policy,
    destination,
  });
  if (decision.release) return { ...result, withheld: 0 };
  const aiProviderUnset = destination.kind === "third-party" && !destination.provider;
  return {
    ok: false,
    error: "document_withheld",
    path: result.path,
    withheld: 1,
    ...withheldCopy({ reason: decision.reason, aiProviderUnset }),
  };
}

export function noteUsedLocalOnlyText(input: {
  readonly path?: string;
  readonly labels: readonly string[];
  readonly policyDocuments: string;
}): boolean {
  if (input.labels.some((l) => l.trim().toLowerCase() === DATA_LOCAL_ONLY_LABEL)) return true;
  if (!isDocumentNote({ path: input.path, labels: input.labels })) return false;
  return input.policyDocuments !== "cloud_allowed";
}
