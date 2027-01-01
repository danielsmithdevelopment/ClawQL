/**
 * memory_ingest MCP tool — writes Obsidian-compatible Markdown under the vault.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  formatEnterpriseCitationsMarkdownBlock,
  normalizeEnterpriseCitations,
  stableEnterpriseCitationsPayload,
  type EnterpriseCitation,
} from "./enterprise-citations.js";
import { readToolOutputsFileForIngest } from "../ingest-file.js";
import { slugifyTitle } from "./slug.js";
import { extractIngestHashes } from "./hashes.js";
import { PolicyVaultWriteRefusedError } from "../vault/policy-protected-paths.js";
import { readVaultTextFile, withVaultWriteLock, writeVaultTextFileAtomic } from "../vault/utils.js";
import { presidioRedactMemoryIngestInput } from "./presidio-ingest.js";
import {
  buildOkfFrontmatterString,
  ensureOkfFrontmatter,
  resolveOkfType,
} from "../okf/frontmatter.js";
import { DEFAULT_OKF_MEMORY_TYPE } from "../okf/types.js";
import { Effect } from "effect";
import { memoryWormCompany } from "../okf/worm-events.js";
import {
  canReadNoteMarkdown,
  defaultIngestAccess,
  noteAccessFromMarkdown,
  requesterUserIdFromMcpContext,
} from "../visibility/can-read-note.js";

export { slugifyTitle, extractIngestHashes };
export type { EnterpriseCitation } from "./enterprise-citations.js";

const MEMORY_DIR = "Memory";

export type MemoryIngestInput = {
  title: string;
  /**
   * OKF required `type` (ClawQL taxonomy: decision, context, error, runbook, …).
   * Defaults to **`context`** when omitted.
   */
  type?: string;
  /** OKF recommended one-line summary (frontmatter `description`). */
  description?: string;
  /** OKF recommended canonical URI for the underlying asset (`resource`). */
  resource?: string | null;
  /** Extra frontmatter tags (always includes `clawql-ingest`). */
  tags?: string[];
  /** ClawQL OKF extension — correlation id for WORM / session trails. */
  correlationId?: string;
  /** ClawQL OKF extension — WORM entry hash when available. */
  wormRef?: string | null;
  /** ClawQL OKF extension — agent identity label. */
  agentId?: string;
  /** ClawQL OKF extension — optional quality / eval verdict. */
  verdict?: string;
  /** ClawQL OKF extension — optional confidence 0–1. */
  confidenceScore?: number;
  /** OKF v0.2 — ISO timestamp after which the entry should be treated as stale. */
  staleAfter?: string;
  /** OKF v0.2 lifecycle status (default `current`). */
  status?: "current" | "stale" | "superseded" | "retracted";
  /** OKF v0.2 — path of the entry that replaced this one. */
  supersededBy?: string | null;
  /** OKF v0.2 — model id recorded under `generated.model`. */
  model?: string;
  /** OKF v0.2 — optional verification block. */
  verified?: {
    by?: string;
    at?: string;
    method?: string;
    reviewer?: string;
  };
  /** OKF v0.2 — provenance sources. */
  sources?: Array<Record<string, string | number>>;
  /**
   * Optional folder under `Memory/` for tenant scope (e.g. team id).
   * Sanitized to a single path segment (`[a-z0-9_-]+`).
   */
  folder?: string;
  insights?: string;
  conversation?: string;
  /**
   * Short structured citations (e.g. from Onyx) stored in the vault section without full corpora (#130).
   * Prefer passing a trimmed list; values are normalized and capped server-side.
   */
  enterpriseCitations?: EnterpriseCitation[];
  toolOutputs?: string | string[];
  /**
   * When set, the server reads UTF-8 from this path and uses it as `toolOutputs` (avoids huge MCP JSON). Path may be
   * absolute or relative to `process.cwd()`. Must fall under `CLAWQL_MEMORY_INGEST_FILE_ROOTS` (required; no cwd
   * default — see docs/security/secure-defaults.md). Disabled when `CLAWQL_MEMORY_INGEST_FILE=0`. If both this and
   * `toolOutputs` are set, the file wins.
   */
  toolOutputsFile?: string;
  wikilinks?: string[];
  sessionId?: string;
  /** When true (default), append a new section to an existing page; duplicate payloads are skipped. */
  append?: boolean;
  /**
   * When true, always pick a new unused vault path (e.g. `summary-2.md`) instead of
   * overwriting or appending to an existing note with the same title.
   */
  createNew?: boolean;
  /** IFC / policy labels written atomically into frontmatter on initial write (e.g. `data:local-only`). */
  ifcLabels?: string[];
  /**
   * Post-write derived-index rebuilds (canonical write remains the vault Markdown).
   * - `embeddings`: ensure memory.db sync (chunk + embedding refresh) ran; default true when memory.db is on
   */
  rebuild?: {
    embeddings?: boolean;
  };
  /** T43: console user who owns the note. */
  ownerUserId?: string;
  /** T43: `org` or `private`. Missing uses the ingest default. */
  visibility?: string;
};

/** Same shape as `memory_recall` / `loadVaultMerkleSnapshotFromDb`. */
export type MerkleSnapshotPayload = {
  rootHex: string;
  leafCount: number;
  treeHeight: number;
  builtAt: string;
};

export type MemoryIngestResult = {
  ok: boolean;
  path?: string;
  skipped?: boolean;
  reason?: string;
  error?: string;
  /** Stable refusal / failure code (e.g. `policy_path_refused` for C19). */
  code?: string;
  /** Content-addressed worm_ref sealed at ingest (sha256:…) when sealing is on. */
  wormRef?: string | null;
  /** When **`CLAWQL_MERKLE_ENABLED=1`**: Merkle row before this ingest’s `memory.db` sync (`null` if no row yet). */
  merkleSnapshotBefore?: MerkleSnapshotPayload | null;
  /** When **`CLAWQL_MERKLE_ENABLED=1`**: Merkle row after sync (vault index fingerprint). */
  merkleSnapshot?: MerkleSnapshotPayload | null;
  /** When Merkle is enabled and comparable: whether **`rootHex`** changed across sync. */
  merkleRootChanged?: boolean;
  /** When **`CLAWQL_CUCKOO_ENABLED=1`** and **`memory.db`** sync ran: membership filter was rebuilt for chunk ids. */
  cuckooMembershipReady?: boolean;
  /** Derived-index rebuild outcomes when requested. */
  rebuild?: {
    embeddings?: { synced: boolean; skipped?: string };
  };
  /** Git-native vault: commit-on-ingest outcome when CLAWQL_MEMORY_BACKEND=git. */
  git?: {
    committed: boolean;
    commitSha?: string;
    skipped?: string;
    pushed?: boolean;
    pushError?: string;
    error?: string;
  };
};

function normalizeWikilink(name: string): string {
  const t = name.trim();
  const m = t.match(/^\[\[(.+)\]\]$/);
  return (m ? m[1] : t).trim();
}

function formatToolOutputs(toolOutputs: string | string[] | undefined): string {
  if (toolOutputs === undefined) return "";
  if (Array.isArray(toolOutputs)) {
    return toolOutputs
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n\n---\n\n");
  }
  return toolOutputs.trim();
}

function sectionPayload(input: MemoryIngestInput): string {
  const toolText = formatToolOutputs(input.toolOutputs);
  return [
    input.insights?.trim() ?? "",
    stableEnterpriseCitationsPayload(input.enterpriseCitations),
    toolText,
    input.conversation?.trim() ?? "",
  ].join("\n\u0000\n");
}

export function hashIngestSection(input: MemoryIngestInput): string {
  const h = createHash("sha256");
  h.update(sectionPayload(input), "utf8");
  return h.digest("hex");
}

function buildSectionBody(
  input: MemoryIngestInput,
  when: string,
  options?: { toolOutputsReadFromFile?: string }
): string {
  const hash = hashIngestSection(input);
  const lines: string[] = [];
  lines.push(`### Ingestion (${when})`);
  if (input.sessionId?.trim()) {
    lines.push(`_Session:_ \`${input.sessionId.trim().replace(/`/g, "'")}\``);
    lines.push("");
  }
  if (input.insights?.trim()) {
    lines.push("#### Insights");
    lines.push(input.insights.trim());
    lines.push("");
  }
  if (input.enterpriseCitations?.length) {
    lines.push(formatEnterpriseCitationsMarkdownBlock(input.enterpriseCitations));
  }
  if (options?.toolOutputsReadFromFile?.trim()) {
    lines.push(
      `*Tool outputs were read on the server from* \`${options.toolOutputsReadFromFile.trim().replace(/`/g, "'")}\`.`
    );
    lines.push("");
  }
  const toolText = formatToolOutputs(input.toolOutputs);
  if (toolText) {
    lines.push("#### Tool outputs");
    lines.push("```text");
    lines.push(toolText);
    lines.push("```");
    lines.push("");
  }
  if (input.conversation?.trim()) {
    lines.push("#### Conversation");
    lines.push("```text");
    lines.push(input.conversation.trim());
    lines.push("```");
    lines.push("");
  }
  lines.push("#### Provenance");
  lines.push(
    `- **Tool:** \`memory_ingest\` · **UTC:** \`${when}\`${input.sessionId?.trim() ? ` · **session:** \`${input.sessionId.trim().replace(/`/g, "'")}\`` : ""}`
  );
  lines.push(
    `- **Section fingerprint:** SHA-256 \`${hash.slice(0, 16)}…\` (canonical hash in the HTML comment below).`
  );
  lines.push("");
  lines.push(`<!-- clawql-hash:${hash} -->`);
  return lines.join("\n");
}

function buildRelatedLinks(wikilinks: string[] | undefined): string {
  if (!wikilinks?.length) return "";
  const items = wikilinks.map((w) => `- [[${normalizeWikilink(w)}]]`).join("\n");
  return `## Related\n\n${items}\n\n`;
}

function inferDescription(input: MemoryIngestInput): string | undefined {
  if (input.description?.trim()) return input.description.trim();
  const insights = input.insights?.trim();
  if (!insights) return undefined;
  const firstLine = insights
    .split("\n")
    .find((l) => l.trim())
    ?.trim();
  if (!firstLine) return undefined;
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine;
}

function buildFrontmatter(title: string, input: MemoryIngestInput, when: string): string {
  return buildOkfFrontmatterString({
    title,
    type: input.type,
    description: inferDescription(input),
    resource: input.resource,
    tags: input.tags,
    timestamp: when,
    createdAt: when,
    correlationId: input.correlationId ?? input.sessionId,
    wormRef: input.wormRef,
    agentId: input.agentId,
    verdict: input.verdict,
    confidenceScore: input.confidenceScore,
    staleAfter: input.staleAfter,
    status: input.status,
    supersededBy: input.supersededBy,
    model: input.model,
    sessionId: input.sessionId,
    verified: input.verified,
    sources: input.sources,
    ownerUserId: input.ownerUserId,
    visibility: input.visibility,
    ifcLabels: input.ifcLabels,
    noteId: randomNoteId(),
  });
}

function randomNoteId(): string {
  return `n_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export type PreparedMemoryIngest =
  | {
      ok: true;
      title: string;
      effective: MemoryIngestInput;
      fileProvenance?: string;
    }
  | { ok: false; error: string };

/**
 * Resolve toolOutputs file, normalize citations, and optional Presidio redact.
 * Pure orchestration helpers for the Effect ingest pipeline (IO at the edges).
 */
async function prepareMemoryIngestEffectiveInputImpl(
  input: MemoryIngestInput
): Promise<PreparedMemoryIngest> {
  const title = input.title?.trim();
  if (!title) {
    return { ok: false, error: "title is required" };
  }

  let effective: MemoryIngestInput = { ...input };
  let fileProvenance: string | undefined;
  if (input.toolOutputsFile?.trim()) {
    const r = await readToolOutputsFileForIngest(input.toolOutputsFile.trim());
    if (!r.ok) {
      return { ok: false, error: r.error };
    }
    fileProvenance = r.displayPath;
    effective = {
      ...input,
      toolOutputs: r.text,
      toolOutputsFile: undefined,
    };
  }

  effective = {
    ...effective,
    enterpriseCitations: normalizeEnterpriseCitations(effective.enterpriseCitations),
  };

  effective = await presidioRedactMemoryIngestInput(effective);
  const access = defaultIngestAccess({
    visibility: effective.visibility,
    ownerUserId: effective.ownerUserId,
  });
  effective = {
    ...effective,
    ownerUserId: access.ownerUserId,
    visibility: access.visibility,
  };
  return { ok: true, title, effective, fileProvenance };
}

export function prepareMemoryIngestEffectiveInputEffect(
  input: MemoryIngestInput
): Effect.Effect<PreparedMemoryIngest, Error> {
  return Effect.tryPromise({
    try: () => prepareMemoryIngestEffectiveInputImpl(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link prepareMemoryIngestEffectiveInputEffect} for Effect callers. */
export async function prepareMemoryIngestEffectiveInput(
  input: MemoryIngestInput
): Promise<PreparedMemoryIngest> {
  return Effect.runPromise(prepareMemoryIngestEffectiveInputEffect(input));
}

/** Vault Markdown write only (under write lock). No index / embedding post-sync. */
async function writeMemoryIngestPageImpl(
  vault: string,
  title: string,
  effective: MemoryIngestInput,
  fileProvenance?: string
): Promise<MemoryIngestResult> {
  const company = memoryWormCompany();
  const slug = slugifyTitle(title);
  const useCqk =
    Boolean(effective.wormRef?.trim()) ||
    process.env.CLAWQL_MEMORY_CQK === "1" ||
    process.env.CLAWQL_MEMORY_CQK?.toLowerCase() === "true";
  const ext = useCqk ? ".cqk" : ".md";
  const folderRaw = effective.folder?.trim().toLowerCase() ?? "";
  const folder = folderRaw.replace(/[^a-z0-9_-]+/g, "").slice(0, 64);
  const baseRel = folder ? `${MEMORY_DIR}/${folder}/${slug}${ext}` : `${MEMORY_DIR}/${slug}${ext}`;
  const append = effective.append !== false;
  const hash = hashIngestSection(effective);
  const when = new Date().toISOString();

  return withVaultWriteLock(vault, async () => {
    let rel = baseRel;
    try {
      rel = await resolveIngestRel(vault, baseRel, ext, effective);
      return await writeMemoryIngestPageUnderLock(
        vault,
        rel,
        title,
        effective,
        append,
        hash,
        when,
        fileProvenance,
        company
      );
    } catch (e) {
      if (e instanceof PolicyVaultWriteRefusedError) {
        return {
          ok: false,
          path: rel,
          error: e.message,
          code: e.code,
        };
      }
      throw e;
    }
  });
}

function ingestRelWithSuffix(baseRel: string, n: number, ext: string): string {
  if (n <= 1) return baseRel;
  const stem = baseRel.endsWith(ext) ? baseRel.slice(0, -ext.length) : baseRel;
  return `${stem}-${n}${ext}`;
}

/**
 * Pick a vault path for ingest. A private save must not append to a company
 * note. A title that belongs to another person's private note uses a new file
 * name instead of "Note not found".
 */
async function resolveIngestRel(
  vault: string,
  baseRel: string,
  ext: string,
  effective: MemoryIngestInput
): Promise<string> {
  const requester = requesterUserIdFromMcpContext();
  const ingestPrivate = effective.visibility === "private";
  for (let n = 1; n <= 1000; n++) {
    const rel = ingestRelWithSuffix(baseRel, n, ext);
    let existing: string;
    try {
      existing = await readVaultTextFile(vault, rel);
    } catch {
      return rel;
    }
    if (!existing) return rel;
    if (effective.createNew === true) continue;
    if (!canReadNoteMarkdown(existing, requester)) continue;
    const access = noteAccessFromMarkdown(existing);
    if (ingestPrivate && access.visibility === "org") continue;
    return rel;
  }
  throw new Error("ingest_path_exhausted");
}

async function writeMemoryIngestPageUnderLock(
  vault: string,
  rel: string,
  title: string,
  effective: MemoryIngestInput,
  append: boolean,
  hash: string,
  when: string,
  fileProvenance: string | undefined,
  company: { orgId?: string; actor?: string }
): Promise<MemoryIngestResult> {
  let existing = "";
  try {
    existing = await readVaultTextFile(vault, rel);
  } catch {
    // missing file → keep existing as ""
  }

  if (existing && !canReadNoteMarkdown(existing, requesterUserIdFromMcpContext())) {
    return {
      ok: false,
      path: rel,
      error: `Note not found: ${rel}`,
      code: "not_found",
    };
  }

  if (existing && extractIngestHashes(existing).has(hash)) {
    return {
      ok: true,
      path: rel,
      skipped: true,
      reason: "Identical ingest payload was already stored (content hash match).",
    };
  }

  const section = buildSectionBody(effective, when, {
    toolOutputsReadFromFile: fileProvenance,
  });
  const related = buildRelatedLinks(effective.wikilinks);

  if (!existing || !append) {
    const provisional = [
      buildFrontmatter(title, effective, when),
      `# ${title}`,
      "",
      related,
      "---",
      "",
      section,
      "",
    ].join("\n");
    const { resolveWormRefForIngest } = await import("../okf/worm-seal.js");
    const sealedWormRef = resolveWormRefForIngest({
      wormRef: effective.wormRef,
      sealedContent: provisional,
    });
    const sealedEffective =
      sealedWormRef !== (effective.wormRef ?? null)
        ? { ...effective, wormRef: sealedWormRef }
        : effective;
    const body =
      sealedWormRef && sealedWormRef !== (effective.wormRef?.trim() || null)
        ? [
            buildFrontmatter(title, sealedEffective, when),
            `# ${title}`,
            "",
            related,
            "---",
            "",
            section,
            "",
          ].join("\n")
        : provisional;
    await writeVaultTextFileAtomic(vault, rel, body);
    try {
      const { upsertOntologyFromVaultNote } = await import("../ontology/ontology-sync.js");
      await upsertOntologyFromVaultNote(vault, rel, body);
    } catch {
      // Ontology index is best-effort; vault write already succeeded.
    }
    const { upsertPathMapEntry } = await import("../crypto/shred.js");
    const mapped = await upsertPathMapEntry(vault, { path: rel });
    const { emitMemoryWormEvent } = await import("../okf/worm-events.js");
    await emitMemoryWormEvent(
      {
        kind: "MEMORY_INGESTED",
        at: when,
        pathId: mapped.pathId,
        correlationId: effective.correlationId,
        wormRef: sealedWormRef,
        ...company,
      },
      { vaultRoot: vault }
    );
    const { stampLocalOnlyOnIngestedNote } = await import("./local-only-stamp.js");
    await stampLocalOnlyOnIngestedNote(vault, rel, effective);
    return { ok: true, path: rel, wormRef: sealedWormRef ?? undefined };
  }

  // Upgrade legacy notes (missing OKF `type`) on append so the vault converges to OKF.
  const upgraded = ensureOkfFrontmatter(existing, {
    title,
    type: resolveOkfType(effective.type) || DEFAULT_OKF_MEMORY_TYPE,
    description: inferDescription(effective),
  });
  const nextProvisional = `${upgraded.trimEnd()}\n\n---\n\n${section}\n`;
  const { resolveWormRefForIngest } = await import("../okf/worm-seal.js");
  const sealedWormRef = resolveWormRefForIngest({
    wormRef: effective.wormRef,
    sealedContent: nextProvisional,
  });
  await writeVaultTextFileAtomic(vault, rel, nextProvisional);
  try {
    const { upsertOntologyFromVaultNote } = await import("../ontology/ontology-sync.js");
    await upsertOntologyFromVaultNote(vault, rel, nextProvisional);
  } catch {
    // Ontology index is best-effort; vault write already succeeded.
  }
  const { upsertPathMapEntry } = await import("../crypto/shred.js");
  const mapped = await upsertPathMapEntry(vault, { path: rel });
  const { emitMemoryWormEvent } = await import("../okf/worm-events.js");
  await emitMemoryWormEvent(
    {
      kind: "MEMORY_INGESTED",
      at: when,
      pathId: mapped.pathId,
      correlationId: effective.correlationId,
      wormRef: sealedWormRef,
      detail: { append: true },
      ...company,
    },
    { vaultRoot: vault }
  );
  const { stampLocalOnlyOnIngestedNote } = await import("./local-only-stamp.js");
  await stampLocalOnlyOnIngestedNote(vault, rel, effective);
  return { ok: true, path: rel, wormRef: sealedWormRef ?? undefined };
}

export function writeMemoryIngestPageEffect(
  vault: string,
  title: string,
  effective: MemoryIngestInput,
  fileProvenance?: string
): Effect.Effect<MemoryIngestResult, Error> {
  return Effect.tryPromise({
    try: () => writeMemoryIngestPageImpl(vault, title, effective, fileProvenance),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link writeMemoryIngestPageEffect} for Effect callers. */
export async function writeMemoryIngestPage(
  vault: string,
  title: string,
  effective: MemoryIngestInput,
  fileProvenance?: string
): Promise<MemoryIngestResult> {
  return Effect.runPromise(writeMemoryIngestPageEffect(vault, title, effective, fileProvenance));
}

/** Public async facade for vault ingest (MCP tools, scripts, automation). */
export async function runMemoryIngest(input: MemoryIngestInput): Promise<MemoryIngestResult> {
  const { runMemoryEffect, memoryIngestProgram } =
    await import("../effect/memory-effect-runtime.js");
  return runMemoryEffect(memoryIngestProgram(input));
}

/** @deprecated Prefer {@link runMemoryIngest} — routes through Effect services. */
async function executeMemoryIngestImpl(input: MemoryIngestInput): Promise<MemoryIngestResult> {
  return runMemoryIngest(input);
}

export function executeMemoryIngestEffect(
  input: MemoryIngestInput
): Effect.Effect<MemoryIngestResult, Error> {
  return Effect.tryPromise({
    try: () => executeMemoryIngestImpl(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link executeMemoryIngestEffect} for Effect callers. */
export async function executeMemoryIngest(input: MemoryIngestInput): Promise<MemoryIngestResult> {
  return Effect.runPromise(executeMemoryIngestEffect(input));
}

/**
 * Vault write + index sync body (vault path already resolved).
 * Routes through native Effect.gen (`executeMemoryIngestCoreEffect`) with live Layers.
 */
export async function executeMemoryIngestCore(
  vault: string,
  input: MemoryIngestInput
): Promise<MemoryIngestResult> {
  const { runMemoryEffect } = await import("../effect/memory-effect-runtime.js");
  const { executeMemoryIngestCoreEffect } = await import("../effect/memory-ingest-effect.js");
  return runMemoryEffect(executeMemoryIngestCoreEffect(vault, input));
}
