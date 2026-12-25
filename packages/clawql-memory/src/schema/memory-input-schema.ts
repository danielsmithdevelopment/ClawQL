/**
 * Authoritative Effect Schema for MCP `memory_ingest` / `memory_recall` inputs.
 *
 * MCP SDK (@modelcontextprotocol/sdk@1.29) still requires Zod at registration —
 * see {@link ./memory-zod-edge.js}. Decode unknown payloads with these schemas
 * inside Effect pipelines; do not treat Zod as the domain validator.
 */

import { Effect, Schema, SchemaIssue } from "effect";
import type { MemoryIngestInput } from "../ingest/ingest.js";
import type { MemoryRecallInput } from "../recall/recall.js";
import { MEMORY_RECALL_SOURCES } from "../recall/recall-sources.js";

// --- Shared descriptions (single source for Schema annotations + Zod edge) ---

export const MEMORY_INGEST_TITLE_DESCRIPTION =
  "Suggested Obsidian page title (used for the file name and heading).";
export const MEMORY_INGEST_TYPE_DESCRIPTION =
  "OKF required `type` (ClawQL taxonomy: decision, context, error, runbook, entity, relationship, task_result, ontology_*, digest). Defaults to context.";
export const MEMORY_INGEST_DESCRIPTION_DESCRIPTION =
  "OKF recommended one-line summary stored in frontmatter `description` (defaults to first insights line).";
export const MEMORY_INGEST_RESOURCE_DESCRIPTION =
  "OKF recommended canonical URI for the underlying asset (`resource`).";
export const MEMORY_INGEST_TAGS_DESCRIPTION =
  "Extra YAML frontmatter tags (always includes clawql-ingest).";
export const MEMORY_INGEST_CORRELATION_ID_DESCRIPTION =
  "ClawQL OKF extension — correlation id linking this note to WORM / session trails (falls back to sessionId).";
export const MEMORY_INGEST_WORM_REF_DESCRIPTION =
  "ClawQL OKF extension — WORM entry hash when available (`worm_ref`).";
export const MEMORY_INGEST_AGENT_ID_DESCRIPTION =
  "ClawQL OKF extension — agent identity label (`agent_id`).";
export const MEMORY_INGEST_VERDICT_DESCRIPTION =
  "ClawQL OKF extension — optional quality / eval verdict.";
export const MEMORY_INGEST_CONFIDENCE_SCORE_DESCRIPTION =
  "ClawQL OKF extension — optional confidence score 0–1 (`confidence_score`).";
export const MEMORY_INGEST_STALE_AFTER_DESCRIPTION =
  "OKF v0.2 — ISO timestamp after which the entry should be treated as stale (`stale_after`).";
export const MEMORY_INGEST_STATUS_DESCRIPTION =
  "OKF v0.2 lifecycle status: current | stale | superseded | retracted (default current).";
export const MEMORY_INGEST_SUPERSEDED_BY_DESCRIPTION =
  "OKF v0.2 — vault-relative path of the entry that replaced this one.";
export const MEMORY_INGEST_MODEL_DESCRIPTION =
  "OKF v0.2 — model id recorded under `generated.model`.";
export const MEMORY_INGEST_VERIFIED_DESCRIPTION =
  "OKF v0.2 — verification block (`by`, `at`, `method`, `reviewer`).";
export const MEMORY_INGEST_SOURCES_DESCRIPTION =
  "OKF v0.2 — provenance sources (URL or session/turn rows).";
export const MEMORY_INGEST_INSIGHTS_DESCRIPTION = "Key insights to persist.";
export const MEMORY_INGEST_CONVERSATION_DESCRIPTION = "Conversation transcript or summary text.";
export const MEMORY_INGEST_TOOL_OUTPUTS_DESCRIPTION =
  "Tool result body, or a list of results to record.";
export const MEMORY_INGEST_TOOL_OUTPUTS_FILE_DESCRIPTION =
  "If set, the ClawQL server reads UTF-8 from this file path and uses it as `toolOutputs` (small MCP payload; " +
  "large content does not go through the tool round-trip). File must be under an allowed root " +
  "(`CLAWQL_MEMORY_INGEST_FILE_ROOTS` required; no cwd default — see docs/security/secure-defaults.md). " +
  "Takes precedence over `toolOutputs` if both are set. Set `CLAWQL_MEMORY_INGEST_FILE=0` to reject.";
export const MEMORY_INGEST_ENTERPRISE_CITATIONS_DESCRIPTION =
  "Optional short citation rows (e.g. trimmed from Onyx `knowledge_search_onyx` JSON). " +
  "Stored as a small Markdown block in the vault — not full retrieval payloads (#130).";
export const MEMORY_INGEST_WIKILINKS_DESCRIPTION =
  "Other vault page names to link with Obsidian [[wikilinks]] (plain names; brackets optional).";
export const MEMORY_INGEST_SESSION_ID_DESCRIPTION = "Optional session label (shown in the note).";
export const MEMORY_INGEST_APPEND_DESCRIPTION =
  "When the page already exists, append a new section (default true). Set false to replace the file.";
export const MEMORY_INGEST_REBUILD_DESCRIPTION =
  "Derived-index rebuilds after the canonical vault Markdown write.";
export const MEMORY_INGEST_REBUILD_EMBEDDINGS_DESCRIPTION =
  "Ensure memory.db chunk/embedding sync after write (default on when memory.db enabled). Set false to skip.";

export const MEMORY_EDIT_PATH_DESCRIPTION =
  "Vault-relative Markdown path under Memory/ (e.g. Memory/handbook.md).";
export const MEMORY_EDIT_OLD_STRING_DESCRIPTION =
  "Exact substring to replace. Must match exactly once in the current note.";
export const MEMORY_EDIT_NEW_STRING_DESCRIPTION =
  "Replacement text for the single old_string match.";
export const MEMORY_EDIT_EXPECTED_HASH_DESCRIPTION =
  "Optional sha256 of the current note content (with or without sha256: prefix). " +
  "When set, concurrent edits fail closed instead of overwriting.";
export const MEMORY_EDIT_SOURCE_LABELS_DESCRIPTION =
  "Optional IFC / provenance labels for the replacement text (e.g. source:untrusted-email). " +
  "Untrusted labels are stamped onto the note (C18).";
export const MEMORY_EDIT_SESSION_ID_DESCRIPTION = "Optional session label for WORM correlation.";
export const MEMORY_EDIT_CORRELATION_ID_DESCRIPTION =
  "Optional correlation id linking this edit to WORM / session trails.";

export const MEMORY_RECALL_QUERY_DESCRIPTION =
  "Natural language or keywords to find in vault Markdown (filename + body + headings).";
export const MEMORY_RECALL_LIMIT_DESCRIPTION =
  "Max notes to return (default: CLAWQL_MEMORY_RECALL_LIMIT or 10).";
export const MEMORY_RECALL_MAX_DEPTH_DESCRIPTION =
  "How many wikilink hops to follow from keyword hits (default: CLAWQL_MEMORY_RECALL_MAX_DEPTH or 2).";
export const MEMORY_RECALL_MIN_SCORE_DESCRIPTION =
  "Minimum keyword match score to seed a note (default: CLAWQL_MEMORY_RECALL_MIN_SCORE or 1).";
export const MEMORY_RECALL_SOURCES_DESCRIPTION =
  "Which recall backends to query. Omit for defaults: vault+vector, plus optional Onyx from env " +
  "(CLAWQL_MEMORY_RECALL_HYBRID_ONYX=1). Master CLAWQL_MEMORY_RECALL_HYBRID was removed in 8.0. " +
  "Returns normalized hits[] + followUps for specialist tools. " +
  "Ignored when schema + filters select structured ontology recall.";
export const MEMORY_RECALL_SCHEMA_DESCRIPTION =
  "Ontology schema for structured predicate mode. Layer 1: legal.Matter (etc). " +
  "Layer 2/3: any dynamically scaffolded entity id (e.g. invoice). Requires filters for legal.*; " +
  "dynamic schemas may omit filters to enumerate all rows. Exact field matching via ontology.db.";
export const MEMORY_RECALL_FILTERS_DESCRIPTION =
  "Field predicate filters for structured mode. Keys are camelCase field names. " +
  "Values are predicates: { gte: 10 }, { gt: 18 }, { eq: 'Active' }, { in: ['A','B'] }, { between: [10, 20] }.";
export const MEMORY_RECALL_CONFIDENCE_MINIMUM_DESCRIPTION =
  "Minimum extraction confidence for ontology hits. EXTRACTED = machine-readable CLAWQL_* only (default). " +
  "INFERRED includes pattern matches. AMBIGUOUS includes conflicting extractions.";

const EnterpriseCitationSchema = Schema.Struct({
  title: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(500)))),
  url: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(2048)))),
  document_id: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(200)))),
  source: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(200)))),
  snippet: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(400)))),
});

const MemoryRebuildSchema = Schema.Struct({
  embeddings: Schema.optional(
    Schema.Boolean.annotate({ description: MEMORY_INGEST_REBUILD_EMBEDDINGS_DESCRIPTION })
  ),
}).annotate({ description: MEMORY_INGEST_REBUILD_DESCRIPTION });

const MemoryRecallSourceSchema = Schema.Literals(MEMORY_RECALL_SOURCES);
const OntologySchemaNameSchema = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
  Schema.check(Schema.isMaxLength(200))
);
const OntologyConfidenceSchema = Schema.Literals(["EXTRACTED", "INFERRED", "AMBIGUOUS"]);
/** Predicate object — keys like gte/gt/eq; values validated at query time. */
const OntologyFilterPredicateSchema = Schema.Record(Schema.String, Schema.Unknown);
const OntologyFiltersSchema = Schema.Record(Schema.String, OntologyFilterPredicateSchema);

/** MCP `memory_ingest` tool arguments — Effect Schema (source of truth). */
export const MemoryIngestInputSchema = Schema.Struct({
  title: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: MEMORY_INGEST_TITLE_DESCRIPTION,
  }),
  type: Schema.optional(
    Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
      description: MEMORY_INGEST_TYPE_DESCRIPTION,
    })
  ),
  description: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_DESCRIPTION_DESCRIPTION })
  ),
  resource: Schema.optional(
    Schema.NullOr(Schema.String).annotate({ description: MEMORY_INGEST_RESOURCE_DESCRIPTION })
  ),
  tags: Schema.optional(
    Schema.mutable(Schema.Array(Schema.String)).annotate({
      description: MEMORY_INGEST_TAGS_DESCRIPTION,
    })
  ),
  correlationId: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_CORRELATION_ID_DESCRIPTION })
  ),
  wormRef: Schema.optional(
    Schema.NullOr(Schema.String).annotate({ description: MEMORY_INGEST_WORM_REF_DESCRIPTION })
  ),
  agentId: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_AGENT_ID_DESCRIPTION })
  ),
  verdict: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_VERDICT_DESCRIPTION })
  ),
  confidenceScore: Schema.optional(
    Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))).annotate({
      description: MEMORY_INGEST_CONFIDENCE_SCORE_DESCRIPTION,
    })
  ),
  staleAfter: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_STALE_AFTER_DESCRIPTION })
  ),
  status: Schema.optional(
    Schema.Literals(["current", "stale", "superseded", "retracted"]).annotate({
      description: MEMORY_INGEST_STATUS_DESCRIPTION,
    })
  ),
  supersededBy: Schema.optional(
    Schema.NullOr(Schema.String).annotate({
      description: MEMORY_INGEST_SUPERSEDED_BY_DESCRIPTION,
    })
  ),
  model: Schema.optional(Schema.String.annotate({ description: MEMORY_INGEST_MODEL_DESCRIPTION })),
  verified: Schema.optional(
    Schema.Struct({
      by: Schema.optional(Schema.String),
      at: Schema.optional(Schema.String),
      method: Schema.optional(Schema.String),
      reviewer: Schema.optional(Schema.String),
    }).annotate({ description: MEMORY_INGEST_VERIFIED_DESCRIPTION })
  ),
  sources: Schema.optional(
    Schema.mutable(
      Schema.Array(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number])))
    ).annotate({ description: MEMORY_INGEST_SOURCES_DESCRIPTION })
  ),
  insights: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_INSIGHTS_DESCRIPTION })
  ),
  conversation: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_CONVERSATION_DESCRIPTION })
  ),
  toolOutputs: Schema.optional(
    Schema.Union([Schema.String, Schema.mutable(Schema.Array(Schema.String))]).annotate({
      description: MEMORY_INGEST_TOOL_OUTPUTS_DESCRIPTION,
    })
  ),
  toolOutputsFile: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_TOOL_OUTPUTS_FILE_DESCRIPTION })
  ),
  enterpriseCitations: Schema.optional(
    Schema.mutable(Schema.Array(EnterpriseCitationSchema))
      .pipe(Schema.check(Schema.isMaxLength(30)))
      .annotate({ description: MEMORY_INGEST_ENTERPRISE_CITATIONS_DESCRIPTION })
  ),
  wikilinks: Schema.optional(
    Schema.mutable(Schema.Array(Schema.String)).annotate({
      description: MEMORY_INGEST_WIKILINKS_DESCRIPTION,
    })
  ),
  sessionId: Schema.optional(
    Schema.String.annotate({ description: MEMORY_INGEST_SESSION_ID_DESCRIPTION })
  ),
  append: Schema.optional(
    Schema.Boolean.annotate({ description: MEMORY_INGEST_APPEND_DESCRIPTION })
  ),
  rebuild: Schema.optional(MemoryRebuildSchema),
  visibility: Schema.optional(Schema.String),
});

export type MemoryIngestInputDecoded = Schema.Schema.Type<typeof MemoryIngestInputSchema>;

const _ingestAssignability: MemoryIngestInputDecoded extends MemoryIngestInput ? true : false =
  true;
void _ingestAssignability;

/** MCP `memory_recall` tool arguments — Effect Schema (source of truth). */
export const MemoryRecallInputSchema = Schema.Struct({
  query: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: MEMORY_RECALL_QUERY_DESCRIPTION,
  }),
  limit: Schema.optional(
    Schema.Number.pipe(
      Schema.check(Schema.isInt()),
      Schema.check(Schema.isBetween({ minimum: 1, maximum: 50 }))
    ).annotate({
      description: MEMORY_RECALL_LIMIT_DESCRIPTION,
    })
  ),
  maxDepth: Schema.optional(
    Schema.Number.pipe(
      Schema.check(Schema.isInt()),
      Schema.check(Schema.isBetween({ minimum: 0, maximum: 10 }))
    ).annotate({
      description: MEMORY_RECALL_MAX_DEPTH_DESCRIPTION,
    })
  ),
  minScore: Schema.optional(
    Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: MEMORY_RECALL_MIN_SCORE_DESCRIPTION,
    })
  ),
  sources: Schema.optional(
    Schema.mutable(Schema.Array(MemoryRecallSourceSchema))
      .pipe(Schema.check(Schema.isMinLength(1)))
      .annotate({ description: MEMORY_RECALL_SOURCES_DESCRIPTION })
  ),
  schema: Schema.optional(
    OntologySchemaNameSchema.annotate({ description: MEMORY_RECALL_SCHEMA_DESCRIPTION })
  ),
  filters: Schema.optional(
    OntologyFiltersSchema.annotate({ description: MEMORY_RECALL_FILTERS_DESCRIPTION })
  ),
  confidenceMinimum: Schema.optional(
    OntologyConfidenceSchema.annotate({
      description: MEMORY_RECALL_CONFIDENCE_MINIMUM_DESCRIPTION,
    })
  ),
});

export type MemoryRecallInputDecoded = Schema.Schema.Type<typeof MemoryRecallInputSchema>;

const _recallAssignability: MemoryRecallInputDecoded extends MemoryRecallInput ? true : false =
  true;
void _recallAssignability;

/** MCP `memory_edit` tool arguments — string-replace format (ADR 0019). */
export const MemoryEditInputSchema = Schema.Struct({
  path: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: MEMORY_EDIT_PATH_DESCRIPTION,
  }),
  old_string: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: MEMORY_EDIT_OLD_STRING_DESCRIPTION,
  }),
  new_string: Schema.String.annotate({ description: MEMORY_EDIT_NEW_STRING_DESCRIPTION }),
  expected_hash: Schema.optional(
    Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
      description: MEMORY_EDIT_EXPECTED_HASH_DESCRIPTION,
    })
  ),
  sourceLabels: Schema.optional(
    Schema.Array(Schema.String).annotate({ description: MEMORY_EDIT_SOURCE_LABELS_DESCRIPTION })
  ),
  sessionId: Schema.optional(
    Schema.String.annotate({ description: MEMORY_EDIT_SESSION_ID_DESCRIPTION })
  ),
  correlationId: Schema.optional(
    Schema.String.annotate({ description: MEMORY_EDIT_CORRELATION_ID_DESCRIPTION })
  ),
});

export type MemoryEditInputDecoded = Schema.Schema.Type<typeof MemoryEditInputSchema>;

function formatParseError(err: Schema.SchemaError): Error {
  const formatted = SchemaIssue.makeFormatterStandardSchemaV1()(err.issue);
  return new Error(JSON.stringify(formatted.issues));
}

/** Decode unknown MCP memory_ingest args into {@link MemoryIngestInputDecoded}. */
export function decodeMemoryIngestInput(
  raw: unknown
): Effect.Effect<MemoryIngestInputDecoded, Error> {
  return Schema.decodeUnknownEffect(MemoryIngestInputSchema)(raw).pipe(
    Effect.mapError(formatParseError)
  );
}

/** Decode unknown MCP memory_recall args into {@link MemoryRecallInputDecoded}. */
export function decodeMemoryRecallInput(
  raw: unknown
): Effect.Effect<MemoryRecallInputDecoded, Error> {
  return Schema.decodeUnknownEffect(MemoryRecallInputSchema)(raw).pipe(
    Effect.mapError(formatParseError)
  );
}

/** Decode unknown MCP memory_edit args into {@link MemoryEditInputDecoded}. */
export function decodeMemoryEditInput(raw: unknown): Effect.Effect<MemoryEditInputDecoded, Error> {
  return Schema.decodeUnknownEffect(MemoryEditInputSchema)(raw).pipe(
    Effect.mapError(formatParseError)
  );
}
