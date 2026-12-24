/**
 * Apply decideDocumentRelease to inference /memory search and get.
 * Provider comes from verified request claims or a server-side model provider.
 * Never from a header, tool argument, or client name.
 */
import {
  decideDocumentRelease,
  decideReleaseForText,
  destinationFromAiProvider,
  DOCUMENT_AI_PROVIDER_UNSET_MESSAGE,
  DOCUMENT_LOCAL_ONLY_MESSAGE,
  getMcpRequestContext,
  isDocumentNote,
  labelsFromNoteText,
  loadDocumentDataPolicyEffect,
} from "clawql-core";
import { Effect } from "effect";
import { getObsidianVaultPath } from "clawql-memory/vault/config";
import { safeWikilinkDisplay } from "clawql-memory/vault/provider-index";
import {
  listVaultMarkdownRelPaths,
  readVaultTextFile,
  stripVaultFrontmatter,
  type MemoryRecallResult,
  type NormalizedRecallHit,
  type RecallHit,
} from "clawql-memory/recall/recall";

export type InferenceMemoryReleaseMeta = {
  readonly withheld: number;
  readonly withheldReason?: string;
  readonly withheldSetting?: string;
};

export function inferenceMemoryAiProvider(serverProvider?: string | null): string | null {
  const fromContext = getMcpRequestContext()?.aiProvider?.trim();
  if (fromContext) return fromContext;
  const named = serverProvider?.trim();
  return named || null;
}

async function loadPolicy() {
  const ctx = getMcpRequestContext();
  return Effect.runPromise(
    loadDocumentDataPolicyEffect({
      orgId: ctx?.orgId ?? ctx?.tenantId,
    })
  );
}

function labelsFromHit(hit: {
  ifcLabels?: readonly string[];
  snippet?: string;
  meta?: { ifcLabels?: unknown };
}): string[] {
  if (hit.ifcLabels?.length) return [...hit.ifcLabels];
  const meta = hit.meta?.ifcLabels;
  if (Array.isArray(meta)) {
    return meta.filter((label): label is string => typeof label === "string" && !!label.trim());
  }
  return labelsFromNoteText(hit.snippet ?? "");
}

function withheldCopy(input: {
  readonly reason: string;
  readonly aiProviderUnset: boolean;
}): Pick<InferenceMemoryReleaseMeta, "withheldReason" | "withheldSetting"> {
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

function hitAllowed(input: {
  readonly path?: string;
  readonly labels: readonly string[];
  readonly snippet?: string;
  readonly policy: Awaited<ReturnType<typeof loadPolicy>>;
  readonly destination: ReturnType<typeof destinationFromAiProvider>;
}): { release: boolean; reason?: string } {
  const byNote = decideDocumentRelease({
    policy: input.policy,
    labels: input.labels,
    isDocument: isDocumentNote({ path: input.path, labels: input.labels }),
    destination: input.destination,
  });
  if (!byNote.release) return { release: false, reason: byNote.reason };
  if (!input.snippet) return { release: true };
  const byText = decideReleaseForText({
    text: input.snippet,
    path: input.path,
    policy: input.policy,
    destination: input.destination,
  });
  if (!byText.release) return { release: false, reason: byText.reason };
  return { release: true };
}

export async function filterInferenceMemoryRecall(
  result: MemoryRecallResult,
  serverProvider?: string | null
): Promise<MemoryRecallResult & InferenceMemoryReleaseMeta> {
  if (!result.ok) return { ...result, withheld: 0 };
  const policy = await loadPolicy();
  const destination = destinationFromAiProvider(inferenceMemoryAiProvider(serverProvider));
  const aiProviderUnset = destination.kind === "third-party" && !destination.provider;
  const refused = new Map<string, string>();
  const allowed = (path: string | undefined, labels: readonly string[], snippet?: string) => {
    const decision = hitAllowed({ path, labels, snippet, policy, destination });
    if (decision.release) return true;
    refused.set(path ?? `anon:${refused.size}`, decision.reason ?? "local_only");
    return false;
  };

  const results = (result.results ?? []).filter((hit: RecallHit) =>
    allowed(hit.path, hit.ifcLabels ?? [], hit.snippet)
  );
  const hits = (result.hits ?? []).filter((hit: NormalizedRecallHit) =>
    allowed(hit.path ?? hit.id, labelsFromHit(hit), hit.snippet)
  );
  const withheld = refused.size;
  const lastReason = [...refused.values()][0] ?? "local_only";
  const indexSurvey = result.indexSurvey
    ? await filterInferenceIndexSurvey(result.indexSurvey, {
        policy,
        destination,
      })
    : result.indexSurvey;
  return {
    ...result,
    results,
    hits,
    ...(indexSurvey ? { indexSurvey } : {}),
    withheld,
    ...(withheld > 0 ? withheldCopy({ reason: lastReason, aiProviderUnset }) : {}),
  };
}

/** Same title rule as the vault index: first H1, else the filename. */
function noteTitleFromMarkdown(rel: string, text: string): string {
  const body = stripVaultFrontmatter(text);
  for (const line of body.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith("# ")) {
      const title = t.slice(2).trim();
      if (title) return title;
    }
  }
  const base = rel.replace(/\\/g, "/").split("/").pop() ?? rel;
  return base.replace(/\.md$/i, "").replace(/-/g, " ");
}

async function notesNamedByTitle(
  title: string
): Promise<Array<{ path: string; labels: string[]; markdown: string }>> {
  const vault = getObsidianVaultPath();
  const want = title.trim().toLowerCase();
  if (!vault || !want) return [];
  const matches: Array<{ path: string; labels: string[]; markdown: string }> = [];
  for (const path of await listVaultMarkdownRelPaths(vault, "", 0)) {
    try {
      const markdown = await readVaultTextFile(vault, path);
      const rawTitle = noteTitleFromMarkdown(path, markdown);
      const displayTitle = safeWikilinkDisplay(rawTitle);
      if (rawTitle.toLowerCase() !== want && displayTitle.toLowerCase() !== want) continue;
      matches.push({ path, labels: labelsFromNoteText(markdown), markdown });
    } catch {
      // Skip unreadable notes.
    }
  }
  return matches;
}

async function surveyNote(
  path: string | undefined
): Promise<{ path?: string; labels: string[]; markdown?: string }> {
  if (!path) return { labels: [] };
  const vault = getObsidianVaultPath();
  if (!vault) return { path, labels: [] };
  try {
    const markdown = await readVaultTextFile(vault, path);
    return { path, labels: labelsFromNoteText(markdown), markdown };
  } catch {
    return { path, labels: [] };
  }
}

async function filterInferenceIndexSurvey(
  survey: NonNullable<MemoryRecallResult["indexSurvey"]>,
  input: {
    readonly policy: Awaited<ReturnType<typeof loadPolicy>>;
    readonly destination: ReturnType<typeof destinationFromAiProvider>;
  }
): Promise<NonNullable<MemoryRecallResult["indexSurvey"]>> {
  const rowAllowed = async (row: { readonly path?: string; readonly title: string }) => {
    if (row.path) {
      const note = await surveyNote(row.path);
      return hitAllowed({
        path: note.path,
        labels: note.labels,
        snippet: note.markdown,
        policy: input.policy,
        destination: input.destination,
      }).release;
    }
    const matches = await notesNamedByTitle(row.title);
    if (matches.length === 0) return true;
    return matches.every(
      (match) =>
        hitAllowed({
          path: match.path,
          labels: match.labels,
          snippet: match.markdown,
          policy: input.policy,
          destination: input.destination,
        }).release
    );
  };
  const catalogHits = [];
  for (const hit of survey.catalogHits) {
    if (await rowAllowed(hit)) catalogHits.push(hit);
  }
  const recentLog = [];
  for (const entry of survey.recentLog) {
    if (await rowAllowed(entry)) recentLog.push(entry);
  }
  return { ...survey, catalogHits, recentLog };
}

export async function decideInferenceMemoryGet(input: {
  readonly path: string;
  readonly content: string;
  readonly serverProvider?: string | null;
}): Promise<
  | { release: true }
  | {
      release: false;
      reason: string;
      withheldReason: string;
      withheldSetting?: string;
    }
> {
  const policy = await loadPolicy();
  const labels = labelsFromNoteText(input.content);
  const destination = destinationFromAiProvider(inferenceMemoryAiProvider(input.serverProvider));
  const decision = decideDocumentRelease({
    policy,
    labels,
    isDocument: isDocumentNote({ path: input.path, labels }),
    destination,
  });
  if (decision.release) {
    const byText = decideReleaseForText({
      text: input.content,
      path: input.path,
      policy,
      destination,
    });
    if (byText.release) return { release: true };
    const aiProviderUnset = destination.kind === "third-party" && !destination.provider;
    return {
      release: false,
      reason: byText.reason,
      ...withheldCopy({ reason: byText.reason, aiProviderUnset }),
    };
  }
  const aiProviderUnset = destination.kind === "third-party" && !destination.provider;
  return {
    release: false,
    reason: decision.reason,
    ...withheldCopy({ reason: decision.reason, aiProviderUnset }),
  };
}
