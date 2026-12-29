/**
 * MCP tool `ingest_external_knowledge` — bulk import into the vault (GitHub #40).
 *
 * - **`source: "markdown"`** + **`documents[]`**: write vault-relative `.md` files (same pipeline as `memory_ingest`).
 * - **`source: "url"`** + **`url`**: fetch HTTPS content when **`CLAWQL_EXTERNAL_INGEST_FETCH=1`** (opt-in network).
 * - No payload: legacy **stub** roadmap JSON (still no writes).
 *
 * Orchestration: native Effect.gen in {@link executeExternalIngestCoreEffect}.
 */

import { getClawqlOptionalToolFlags } from "clawql-api";
import { gatewayRedactionEnabled, maybeGatewayRedactText } from "clawql-api";
import { Effect } from "effect";
import { memoryDbLiveLayer } from "clawql-memory/plugin";
import { assertSafeWebUrl, fetchRawUrl } from "clawql-web";
import { buildUrlIngestNote, formatUrlResponseAsMarkdown } from "./url-format.js";
import {
  buildEnrichedUrlIngestNote,
  enrichBinaryUrlIngest,
  isBinaryDocumentContentType,
} from "./url-binary-enrich.js";
import { stampIfcLabelsOnMarkdown } from "clawql-memory/edit/ifc-note-labels";
import { slugifyTitle } from "clawql-memory/ingest/slug";
import {
  resolveVaultPath,
  withVaultWriteLock,
  writeVaultTextFileAtomic,
} from "clawql-memory/vault/utils";

/** Imported text came from outside, so a session that reads it needs approval to write or send. */
const EXTERNAL_LABELS = ["source:untrusted-external"];

const MAX_DOCUMENTS = 50;
const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;

/**
 * SSRF gate for URL ingest — delegates to clawql-web `assertSafeWebUrl`
 * (same https / localhost-http / private+metadata blocks).
 */
export function assertSafeExternalIngestUrl(urlStr: string): URL {
  return assertSafeWebUrl(urlStr);
}

export type ExternalIngestDocumentInput = {
  /** Vault-relative path (must end with `.md`; no `..`). */
  path: string;
  /** Markdown body UTF-8. */
  markdown: string;
};

export type ExternalIngestInput = {
  /** `markdown` (default when `documents` set) | `url` | other — reserved for future providers. */
  source?: string;
  /** Default **true**: validate only; no vault writes. Set **false** to import. */
  dryRun?: boolean;
  /** Reserved for future provider scoping. */
  scope?: string;
  /** Bulk Markdown files ( **`source`** defaults to **`markdown`** ). */
  documents?: ExternalIngestDocumentInput[];
  /** HTTPS URL to fetch when **`source`** is **`url`**. */
  url?: string;
};

export type ExternalIngestResult = {
  ok: boolean;
  /** Present for the legacy no-payload preview. */
  stub?: boolean;
  /** `CLAWQL_EXTERNAL_INGEST=1` — tool enabled. */
  enabled: boolean;
  vaultConfigured: boolean;
  hint?: string;
  message: string;
  roadmap?: string[];
  relatedIssues?: number[];
  /** When **`CLAWQL_MERKLE_ENABLED=1`** and **`memory.db`** is available: current vault Merkle row. */
  merkleSnapshot?: {
    rootHex: string;
    leafCount: number;
    treeHeight: number;
    builtAt: string;
  } | null;
  /** When **`CLAWQL_CUCKOO_ENABLED=1`** and the sidecar is on. */
  cuckooMembershipReady?: boolean;
  dryRun?: boolean;
  /** Paths written (or that would be written). */
  importedPaths?: string[];
  /** Validation failures for individual documents (import still succeeds for others when partial). */
  documentErrors?: { path: string; error: string }[];
  error?: string;
};

/** Opt-in for this tool + non-stub imports. */
export function externalIngestFeatureEnabled(): boolean {
  return getClawqlOptionalToolFlags().externalIngestPreview;
}

export function envFetchAllowed(): boolean {
  return process.env.CLAWQL_EXTERNAL_INGEST_FETCH?.trim() === "1";
}

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function validateMarkdownPath(rel: string): string | null {
  const n = normalizeRelPath(rel);
  if (!n.toLowerCase().endsWith(".md")) {
    return "path must end with .md";
  }
  if (n.split("/").some((x) => x === "..")) {
    return "path must not contain ..";
  }
  return null;
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function defaultPathForUrl(urlStr: string): string {
  let pathname = "/fetched";
  try {
    pathname = new URL(urlStr).pathname || "/";
  } catch {
    /* use default */
  }
  const seg = pathname.split("/").filter(Boolean).pop() || "page";
  const base = seg.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "page";
  const safe = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
  const slug = slugifyTitle(safe).slice(0, 80) || "fetched";
  return `Memory/external/${slug}.md`;
}

/**
 * Fetch a URL for IDP / external ingest via clawql-web (`fetchRawUrl`).
 * Returns UTF-8 `body` for markdown formatting plus raw `bytes` for
 * pdf-inspector / anydoc classification before Docling.
 */
async function fetchUrlResourceImpl(
  urlStr: string,
  options: { unsafeFetchForTests?: typeof fetch; fetchImpl?: typeof fetch } = {}
): Promise<{
  body: string;
  bytes: Uint8Array;
  contentType: string | null;
  finalUrl: string;
}> {
  const raw = await fetchRawUrl(urlStr, {
    unsafeFetchForTests: options.unsafeFetchForTests ?? options.fetchImpl,
  });
  const body = new TextDecoder("utf-8", { fatal: false }).decode(raw.bytes);
  return {
    body,
    bytes: raw.bytes,
    contentType: raw.contentType,
    finalUrl: raw.finalUrl,
  };
}

export type PlannedMarkdownDoc = { rel: string; markdown: string };

/** Validate + optional Presidio redact for Markdown documents. */
async function prepareMarkdownDocumentsImpl(
  documents: ExternalIngestDocumentInput[],
  vault: string
): Promise<{
  planned: PlannedMarkdownDoc[];
  docErrors: { path: string; error: string }[];
}> {
  const docErrors: { path: string; error: string }[] = [];
  const planned: PlannedMarkdownDoc[] = [];

  for (const d of documents) {
    const rel = normalizeRelPath(d.path);
    const pe = validateMarkdownPath(rel);
    if (pe) {
      docErrors.push({ path: d.path, error: pe });
      continue;
    }
    if (Buffer.byteLength(d.markdown ?? "", "utf8") > MAX_MARKDOWN_BYTES) {
      docErrors.push({ path: d.path, error: "markdown exceeds size cap" });
      continue;
    }
    try {
      resolveVaultPath(vault, rel);
    } catch (e: unknown) {
      docErrors.push({ path: d.path, error: e instanceof Error ? e.message : String(e) });
      continue;
    }
    let markdown = d.markdown ?? "";
    if (gatewayRedactionEnabled()) {
      markdown = await maybeGatewayRedactText(markdown);
    }
    planned.push({ rel, markdown });
  }

  return { planned, docErrors };
}

async function writePlannedMarkdownDocumentsImpl(
  vault: string,
  planned: PlannedMarkdownDoc[]
): Promise<void> {
  await withVaultWriteLock(vault, async () => {
    for (const p of planned) {
      const labeled = await stampIfcLabelsOnMarkdown(p.markdown, EXTERNAL_LABELS);
      await writeVaultTextFileAtomic(vault, p.rel, labeled);
    }
  });
}

async function writeUrlIngestNoteImpl(
  vault: string,
  targetRel: string,
  finalUrl: string,
  body: string,
  contentType: string | null,
  bytes?: Uint8Array
): Promise<void> {
  let note: string;
  if (bytes && isBinaryDocumentContentType(contentType)) {
    const enriched = await enrichBinaryUrlIngest(bytes, contentType, finalUrl);
    note = buildEnrichedUrlIngestNote(finalUrl, enriched, isoNow());
  } else {
    const formatted = formatUrlResponseAsMarkdown(body, contentType, finalUrl);
    note = buildUrlIngestNote(finalUrl, formatted, isoNow());
  }
  await withVaultWriteLock(vault, async () => {
    const labeled = await stampIfcLabelsOnMarkdown(note, EXTERNAL_LABELS);
    await writeVaultTextFileAtomic(vault, targetRel, labeled);
  });
}

/**
 * Sync gate / payload classification (no IO). Early {@link ExternalIngestResult}
 * or a plan for Effect stages.
 */
export type ExternalIngestPrelude =
  | { kind: "result"; result: ExternalIngestResult }
  | {
      kind: "url";
      vault: string;
      url: string;
      targetRel: string;
      dryRun: boolean;
    }
  | {
      kind: "markdown";
      vault: string;
      documents: ExternalIngestDocumentInput[];
      dryRun: boolean;
    }
  | {
      kind: "stub";
      vault: string;
      dryRun: boolean;
      srcLabel: string;
    };

export function evaluateExternalIngestPrelude(
  vault: string | null,
  input: ExternalIngestInput
): ExternalIngestPrelude {
  const vaultConfigured = vault !== null;
  if (!getClawqlOptionalToolFlags().enableDocuments) {
    return {
      kind: "result",
      result: {
        ok: false,
        stub: true,
        enabled: false,
        vaultConfigured,
        hint: "Set CLAWQL_ENABLE_DOCUMENTS=1 (or unset) for document tools. See docs/mcp/mcp-tools.md.",
        message: "Document tools are disabled (CLAWQL_ENABLE_DOCUMENTS=0).",
        roadmap: [],
        relatedIssues: [40],
      },
    };
  }
  const enabled = externalIngestFeatureEnabled();
  const dryRun = input.dryRun !== false;

  if (!enabled) {
    return {
      kind: "result",
      result: {
        ok: false,
        stub: true,
        enabled: false,
        vaultConfigured,
        hint: "External bulk ingest is not enabled. Set CLAWQL_EXTERNAL_INGEST=1. See docs/mcp/external-ingest.md.",
        message:
          "Feature disabled. Set CLAWQL_EXTERNAL_INGEST=1 to import Markdown or (with CLAWQL_EXTERNAL_INGEST_FETCH=1) fetch a URL.",
        roadmap: [],
        relatedIssues: [40, 24, 25, 27],
      },
    };
  }

  const documents = input.documents;
  const urlRaw = input.url?.trim();
  const src = (input.source ?? "").trim().toLowerCase();

  const hasImportPayload =
    (documents !== undefined && documents.length > 0) || Boolean(urlRaw) || src === "url";

  if (hasImportPayload && (!vaultConfigured || !vault)) {
    return {
      kind: "result",
      result: {
        ok: false,
        enabled: true,
        vaultConfigured: false,
        message: "Obsidian vault is not configured. Set CLAWQL_OBSIDIAN_VAULT_PATH.",
        error: "vault_missing",
      },
    };
  }

  if (!vault) {
    return {
      kind: "result",
      result: {
        ok: true,
        stub: true,
        enabled: true,
        vaultConfigured: false,
        message:
          "No import payload. Configure CLAWQL_OBSIDIAN_VAULT_PATH to import Markdown or fetch URLs. " +
          "Pass documents[] or url + source url (with CLAWQL_EXTERNAL_INGEST_FETCH=1).",
        roadmap: [
          "Markdown: pass documents[] with vault-relative .md paths (dryRun defaults true).",
          'URL: set source to "url", pass url (https), scope as optional target path, and CLAWQL_EXTERNAL_INGEST_FETCH=1.',
          "Secrets: per-provider env vars for future Notion/Confluence/GitHub plugins; never logged.",
          "Orchestration: writes use the vault lock; syncMemoryDbForVaultScanRoot + _INDEX_ page after import.",
        ],
        relatedIssues: [40, 24, 25, 27],
      },
    };
  }

  if (documents?.length && urlRaw) {
    return {
      kind: "result",
      result: {
        ok: false,
        enabled: true,
        vaultConfigured: true,
        message: "Pass only one of documents[] or url, not both.",
        error: "conflicting_payload",
      },
    };
  }

  if (urlRaw || src === "url") {
    if (!urlRaw) {
      return {
        kind: "result",
        result: {
          ok: false,
          enabled: true,
          vaultConfigured: true,
          message: 'source "url" requires a non-empty url string.',
          error: "url_required",
        },
      };
    }
    if (!envFetchAllowed()) {
      return {
        kind: "result",
        result: {
          ok: false,
          enabled: true,
          vaultConfigured: true,
          message:
            "URL fetch is disabled. Set CLAWQL_EXTERNAL_INGEST_FETCH=1 to allow HTTPS fetch from this tool.",
          error: "fetch_disabled",
        },
      };
    }
    const targetRel = input.scope?.trim()
      ? normalizeRelPath(input.scope)
      : defaultPathForUrl(urlRaw);
    const pathErr = validateMarkdownPath(targetRel);
    if (pathErr) {
      return {
        kind: "result",
        result: {
          ok: false,
          enabled: true,
          vaultConfigured: true,
          message: `Invalid target path: ${pathErr}`,
          error: "invalid_path",
        },
      };
    }
    try {
      resolveVaultPath(vault, targetRel);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        kind: "result",
        result: {
          ok: false,
          enabled: true,
          vaultConfigured: true,
          message: msg,
          error: "invalid_path",
        },
      };
    }
    return { kind: "url", vault, url: urlRaw, targetRel, dryRun };
  }

  if (documents !== undefined && documents.length > 0) {
    if (documents.length > MAX_DOCUMENTS) {
      return {
        kind: "result",
        result: {
          ok: false,
          enabled: true,
          vaultConfigured: true,
          message: `At most ${MAX_DOCUMENTS} documents per call.`,
          error: "too_many_documents",
        },
      };
    }
    return { kind: "markdown", vault, documents, dryRun };
  }

  return {
    kind: "stub",
    vault,
    dryRun,
    srcLabel: input.source?.trim() || "unspecified",
  };
}

/**
 * Run external ingest: Markdown documents and/or (opt-in) URL fetch.
 * Promise façade over native Effect.gen staging (dynamic import avoids cycle).
 */
export async function executeExternalIngestCore(
  vault: string | null,
  input: ExternalIngestInput
): Promise<ExternalIngestResult> {
  const { executeExternalIngestCoreEffect } = await import("../effect/external-ingest-effect.js");
  return Effect.runPromise(
    executeExternalIngestCoreEffect(vault, input).pipe(Effect.provide(memoryDbLiveLayer()))
  );
}

/** Public async facade for external ingest (MCP tools, scripts). */
export async function runIngestExternalKnowledge(
  input: ExternalIngestInput
): Promise<ExternalIngestResult> {
  const { runDocumentsEffect, documentsIngestProgram } =
    await import("../effect/documents-effect-runtime.js");
  return runDocumentsEffect(documentsIngestProgram(input));
}

function fsError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** Fetch a URL for external ingest (Effect-primary). */
export function fetchUrlResourceEffect(
  urlStr: string,
  options: { unsafeFetchForTests?: typeof fetch; fetchImpl?: typeof fetch } = {}
): Effect.Effect<
  {
    body: string;
    bytes: Uint8Array;
    contentType: string | null;
    finalUrl: string;
  },
  Error
> {
  return Effect.tryPromise({
    try: () => fetchUrlResourceImpl(urlStr, options),
    catch: fsError,
  });
}

/** Promise façade for callers that still await URL fetch. */
export async function fetchUrlResource(
  urlStr: string,
  options: { unsafeFetchForTests?: typeof fetch; fetchImpl?: typeof fetch } = {}
): Promise<{
  body: string;
  bytes: Uint8Array;
  contentType: string | null;
  finalUrl: string;
}> {
  return Effect.runPromise(fetchUrlResourceEffect(urlStr, options));
}

/** Validate + optional Presidio redact for Markdown documents (Effect-primary). */
export function prepareMarkdownDocumentsEffect(
  documents: ExternalIngestDocumentInput[],
  vault: string
): Effect.Effect<
  { planned: PlannedMarkdownDoc[]; docErrors: { path: string; error: string }[] },
  Error
> {
  return Effect.tryPromise({
    try: () => prepareMarkdownDocumentsImpl(documents, vault),
    catch: fsError,
  });
}

/** Promise façade for callers that still await markdown prepare. */
export async function prepareMarkdownDocuments(
  documents: ExternalIngestDocumentInput[],
  vault: string
): Promise<{
  planned: PlannedMarkdownDoc[];
  docErrors: { path: string; error: string }[];
}> {
  return Effect.runPromise(prepareMarkdownDocumentsEffect(documents, vault));
}

/** Write planned markdown documents into the vault (Effect-primary). */
export function writePlannedMarkdownDocumentsEffect(
  vault: string,
  planned: PlannedMarkdownDoc[]
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => writePlannedMarkdownDocumentsImpl(vault, planned),
    catch: fsError,
  });
}

/** Promise façade for callers that still await vault markdown writes. */
export async function writePlannedMarkdownDocuments(
  vault: string,
  planned: PlannedMarkdownDoc[]
): Promise<void> {
  return Effect.runPromise(writePlannedMarkdownDocumentsEffect(vault, planned));
}

/** Write a URL ingest note into the vault (Effect-primary). */
export function writeUrlIngestNoteEffect(
  vault: string,
  targetRel: string,
  finalUrl: string,
  body: string,
  contentType: string | null,
  bytes?: Uint8Array
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => writeUrlIngestNoteImpl(vault, targetRel, finalUrl, body, contentType, bytes),
    catch: fsError,
  });
}

/** Promise façade for callers that still await URL ingest note writes. */
export async function writeUrlIngestNote(
  vault: string,
  targetRel: string,
  finalUrl: string,
  body: string,
  contentType: string | null,
  bytes?: Uint8Array
): Promise<void> {
  return Effect.runPromise(
    writeUrlIngestNoteEffect(vault, targetRel, finalUrl, body, contentType, bytes)
  );
}
