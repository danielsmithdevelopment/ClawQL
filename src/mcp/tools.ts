/**
 * tools.ts
 *
 * Core tools: search, execute, then immediately cache + audit (non-negotiable; must not follow optional branches that could throw). audit = in-process ring buffer (#89); cache = in-process LRU KV (#75).
 * Optional: **`sandbox_exec`** via ClawQLInstance `sandbox.enabled` (Kata / Docker / Seatbelt / bridge).
 * Optional: **`data_query` / `data_ingest` / `data_status`** via instance `data.enabled` — Node DuckDB (`clawql-data`).
 * memory_ingest / memory_edit / memory_recall / memory_sync — Obsidian vault notes (`memory.enabled` in instance/tier config).
 * Optional: ingest_external_knowledge — documents tier (`documents.enabled`).
 * Optional: knowledge_search_onyx — `documents.onyx.enabled`.
 * Optional: schedule / notify / workflow — `automation.*` in instance/tier config.
 * Opt-in (8.0 demotion): ouroboros_* + clawql_think via clawql-harness (GitHub #141) — default OFF,
 * gate with CLAWQL_ENABLE_OUROBOROS_TOOLS=1 or instance/tier ouroboros.enabled; optional
 * CLAWQL_OUROBOROS_DATABASE_URL for Postgres lineage (#142).
 * Plugin enablement: {@link resolvePluginCompositionFlags} / ClawQLInstance — not CLAWQL_ENABLE_*.
 * Single-spec OpenAPI `execute` prefers REST for plain `fields` (auto); nested GraphQL
 * selection sets still use in-process OpenAPI→GraphQL (`CLAWQL_OPENAPI_EXECUTE_PATH`).
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Effect } from "effect";
import {
  callCoreCelldToolEffect,
  coreCelldProxyEnabledAsync,
  decodeExecuteInput,
  decodeResumeInput,
  decodeSearchInput,
  executeToolZodShape,
  resumeToolZodShape,
  ExecuteService,
  getPackageRoot,
  loadSpec,
  resolveBundledProvider,
  resumeClawqlExecutionEffect,
  SearchService,
  searchToolZodShape,
  sourcesProposeToolZodShape,
  cacheToolZodShape,
  auditToolZodShape,
  skillsListToolZodShape,
  skillsGetToolZodShape,
  handleSkillsListToolInput,
  handleSkillsGetToolInput,
  buildVarArgs,
  buildVarDeclarations,
  capturePathParams,
  discoveryTypeToGraphQL,
  normalizeArgsForField,
  operationIdToGraphQLName,
  operationIdToRunStyleName,
  defaultFields,
  executeOutputFields,
  projectRestByFields,
  buildConsoleLinkEffect,
  consoleLinkEnabled,
  plainProxyEnabled,
  programsEnabled,
  durableProgramsEnabled,
  searchClawqlDocsEffect,
  accumulateSessionIfcReadEffect,
  sessionIfcEnabledEffect,
  PendingExecutionLive,
} from "clawql-api";
import { z } from "zod";
import { currentLoadSpecEffect, getClawqlApi } from "../composition/clawql-api-adapters.js";
import { resolvePluginCompositionFlags } from "../composition/resolve-plugin-flags.js";
import { handleCacheToolInput } from "./clawql-cache.js";
import { handleAuditToolInput } from "./clawql-audit.js";
import { wrapRegisteredMcpToolHandler } from "./mcp-tool-wrap.js";
import {
  agentChatListThreadsZodShape,
  agentChatPromptChildZodShape,
  agentChatStartChildZodShape,
  agentChatWaitChildZodShape,
  handleAgentChatListThreadsToolInput,
  handleAgentChatPromptChildToolInput,
  handleAgentChatStartChildToolInput,
  handleAgentChatWaitChildToolInput,
} from "./agent-chat-env-tools.js";
import { getMcpRequestContext, tenantScopedSessionId } from "./mcp-request-context.js";
import {
  decideDocumentRelease,
  destinationFromAiProvider,
  isDocumentNote,
  loadDocumentDataPolicyEffect,
  noteProcessRegisteredCapabilityTools,
} from "clawql-core";
import { resolveOrgConnectionHome } from "../provider-vault/org-connection-secrets.js";

/** Lazily loaded when INSTANCE_SPEC/tier enables the matching surface (§11.1 zero-import). */
type ChatgptExtMod = typeof import("clawql-chatgpt-extensions");
type MemorySyncMod = typeof import("../home-sync/memory-sync.js");
type SourcesMod = typeof import("clawql-api/sources");
type ProgramMod = typeof import("clawql-api/program");

let optionalToolDepsWired = false;
let chatgptExtensionsMod: ChatgptExtMod | null = null;
let memorySyncMod: MemorySyncMod | null = null;
let sourcesMod: SourcesMod | null = null;
let programMod: ProgramMod | null = null;
let sourcesProposeFetchForTests: typeof fetch | undefined;

async function loadSourcesMod(): Promise<SourcesMod> {
  if (!sourcesMod) sourcesMod = await import("clawql-api/sources");
  return sourcesMod;
}

async function loadProgramMod(): Promise<ProgramMod> {
  if (!programMod) programMod = await import("clawql-api/program");
  return programMod;
}

/**
 * Dynamic-import optional packages only when composition flags enable them.
 * Call from {@link createRegisteredMcpServerAsync} before {@link registerTools}.
 */
export async function wireOptionalToolDeps(): Promise<void> {
  if (optionalToolDepsWired) return;
  optionalToolDepsWired = true;
  const flags = resolvePluginCompositionFlags();

  const needAutomation =
    flags.enableSchedule ||
    flags.enableNotify ||
    flags.enableWorkflow ||
    flags.enableArgoCd ||
    flags.enableHitlLabelStudio;
  const needDocuments = flags.enableDocuments || flags.enableOnyxKnowledge;
  const needMemory = flags.enableMemory;

  let handleKnowledgeSearchOnyxToolInput:
    ((params: unknown) => Promise<{ content: { type: "text"; text: string }[] }>) | null = null;

  if (needDocuments) {
    const docs = await import("clawql-documents/plugin");
    docs.configureDocumentsPluginDeps({
      execute: (params) => handleClawqlExecuteToolInput(params),
      onPipelineHop: async (event) => {
        try {
          const { publishDocumentPipelineHopEvent } =
            await import("clawql-automation/nats/publish-hooks");
          await publishDocumentPipelineHopEvent({
            correlation_id: event.correlation_id,
            hop: {
              index: event.hop.index,
              stage: event.hop.stage,
              operationId: event.hop.operationId,
              ok: event.hop.ok,
              skipped: event.hop.skipped,
              error: event.hop.error,
            },
          });
        } catch {
          /* NATS publish optional */
        }
      },
    });
    handleKnowledgeSearchOnyxToolInput = (params) =>
      docs.handleKnowledgeSearchOnyxToolInput(params);
  }

  if (needAutomation) {
    const auto = await import("clawql-automation/plugin");
    auto.configureAutomationPluginDeps({
      execute: (params) => handleClawqlExecuteToolInput(params),
    });
  }

  if (needMemory) {
    if (flags.enableOnyxKnowledge && handleKnowledgeSearchOnyxToolInput) {
      const { configureMemoryOnyxSearch } = await import("clawql-memory/recall/onyx-recall");
      configureMemoryOnyxSearch((params) => handleKnowledgeSearchOnyxToolInput!(params));
    }
    const { configureHomeSyncHooks } = await import("../composition/configure-home-sync.js");
    configureHomeSyncHooks();
    memorySyncMod = await import("../home-sync/memory-sync.js");
  }

  if (flags.enableChatgptExtensions) {
    chatgptExtensionsMod = await import("clawql-chatgpt-extensions");
  }
}

/** Test helper — allow re-wiring after env/flag changes. */
export function resetOptionalToolDepsForTests(): void {
  optionalToolDepsWired = false;
  chatgptExtensionsMod = null;
  memorySyncMod = null;
  sourcesMod = null;
  programMod = null;
  sourcesProposeFetchForTests = undefined;
}

/** Test hook — inject a fetch double for `sources_propose` without skipping SSRF in production. */
export function setSourcesProposeFetchForTests(fn: typeof fetch | undefined): void {
  sourcesProposeFetchForTests = fn;
}

export { executeOutputFields, projectRestByFields } from "clawql-api";

type GraphQLFieldInfo = { name: string; args: string[] };

/**
 * On startup: log whether pregenerated GraphQL introspection exists on disk (optional).
 * Returns whether a file was found (for smoke scripts and diagnostics).
 */
export async function preloadSchemaFieldCacheFromDisk(): Promise<boolean> {
  const spec = await loadSpec();
  if (spec.multi) {
    console.error(
      "[tools] Multi-spec mode: skipping GraphQL introspection cache (OpenAPI execute uses REST when CLAWQL_GRAPHQL_SOURCES is unset)."
    );
    return false;
  }
  const parsed = await tryLoadIntrospectionFromDisk();
  if (!parsed) return false;
  return true;
}

/** @deprecated No-op; retained for test compatibility. */
export function resetSchemaFieldCache(): void {}

/** MCP `search` implementation (exported for tests). Effect Schema is authoritative. */
export async function handleClawqlSearchToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  return getClawqlApi().run(
    Effect.gen(function* () {
      const params = yield* decodeSearchInput(raw);
      // Default: celld CoreToolsDO when reachable; Bun/host MCP when disabled/unreachable.
      const useCelld = yield* Effect.promise(() => coreCelldProxyEnabledAsync());
      if (useCelld) {
        const proxied = yield* callCoreCelldToolEffect("search", {
          query: params.query,
          ...(params.limit != null ? { limit: params.limit } : {}),
        });
        const { searchVaultNotesForMcp } = yield* Effect.promise(
          () => import("clawql-memory/recall/search-notes")
        );
        const noteSearch = yield* Effect.promise(() =>
          searchVaultNotesForMcp({ query: params.query, limit: params.limit })
        );
        const first = proxied.content[0];
        let body: Record<string, unknown> = {};
        if (
          first &&
          typeof first === "object" &&
          "text" in first &&
          typeof first.text === "string"
        ) {
          try {
            body = JSON.parse(first.text) as Record<string, unknown>;
          } catch {
            body = { message: first.text };
          }
        }
        body.notes = noteSearch.notes;
        body.withheld = noteSearch.withheld;
        if (noteSearch.withheldReason) body.withheldReason = noteSearch.withheldReason;
        if (noteSearch.withheldSetting) body.withheldSetting = noteSearch.withheldSetting;
        return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
      }
      const search = yield* SearchService;
      const { formattedText } = yield* search.search(params);
      const { searchVaultNotesForMcp } = yield* Effect.promise(
        () => import("clawql-memory/recall/search-notes")
      );
      const noteSearch = yield* Effect.promise(() =>
        searchVaultNotesForMcp({ query: params.query, limit: params.limit })
      );
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(formattedText) as Record<string, unknown>;
      } catch {
        body = { results: [], message: formattedText };
      }
      body.notes = noteSearch.notes;
      body.withheld = noteSearch.withheld;
      if (noteSearch.withheldReason) body.withheldReason = noteSearch.withheldReason;
      if (noteSearch.withheldSetting) body.withheldSetting = noteSearch.withheldSetting;
      const noteLabels = noteSearch.notes.flatMap((n) => n.ifcLabels ?? []);
      if (noteLabels.length > 0) body.sessionIfcLabels = [...new Set(noteLabels)];
      return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
    })
  );
}

/** MCP `execute` implementation (exported for tests). Effect Schema is authoritative. */
export async function handleClawqlExecuteToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  return getClawqlApi().run(
    Effect.gen(function* () {
      const params = yield* decodeExecuteInput(raw);
      // Host-only: bind IFC labels to this MCP session (never from agent args).
      const mcpCtx = getMcpRequestContext();
      const sessionId = tenantScopedSessionId(mcpCtx);
      const tenantId = mcpCtx?.tenantId?.trim();
      if (sessionId) {
        const { getSessionLabelsSync } = yield* Effect.promise(() => import("clawql-api"));
        const labels = getSessionLabelsSync(sessionId);
        const policy = yield* loadDocumentDataPolicyEffect({
          orgId: mcpCtx?.orgId ?? mcpCtx?.tenantId,
        });
        const destination = destinationFromAiProvider(mcpCtx?.aiProvider);
        const labelList = [...labels];
        const decision = decideDocumentRelease({
          policy,
          labels: labelList,
          isDocument: isDocumentNote({ labels: labelList }),
          destination,
        });
        if (!decision.release && destination.kind === "third-party") {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  ok: false,
                  error:
                    "This session read local-only document text, so calls that send data outside are refused.",
                }),
              },
            ],
          };
        }
      }
      const useCelld = yield* Effect.promise(() => coreCelldProxyEnabledAsync());
      if (useCelld) {
        const proxied = yield* callCoreCelldToolEffect("execute", {
          operationId: params.operationId,
          args: params.args ?? {},
          ...(params.fields != null ? { fields: params.fields } : {}),
        });
        return { content: [...proxied.content] };
      }
      const execute = yield* ExecuteService;
      const { content } = yield* execute.execute({
        ...params,
        ...(sessionId ? { sessionId } : {}),
        ...(tenantId ? { tenantId } : {}),
      });
      return { content: [...content] };
    })
  );
}

export async function handleClawqlResumeToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  return getClawqlApi().run(
    Effect.gen(function* () {
      const params = yield* decodeResumeInput(raw);
      // MCP channel is decline-only — approve never reaches decide/WORM.
      const content = yield* resumeClawqlExecutionEffect({
        executionId: params.executionId,
        decision: params.decision ?? "decline",
        channel: "mcp",
      });
      return { content: [...content] };
    })
  );
}

/** MCP `sources_propose` — preview or park a custom source. Approval is operator-only (CLI/console). */
export async function handleSourcesProposeToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  const sources = await loadSourcesMod();
  return getClawqlApi().run(
    Effect.gen(function* () {
      const o = (raw ?? {}) as Record<string, unknown>;
      const url = typeof o.url === "string" ? o.url : "";
      if (!url.trim()) {
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ ok: false, error: "url required" }) },
          ],
        };
      }
      const proposedBy = yield* sources.agentPrincipalFromSessionIdEffect(
        typeof o.sessionId === "string" ? o.sessionId : undefined
      );
      const ctx = getMcpRequestContext();
      const orgKey = ctx?.orgId?.trim() || ctx?.tenantId?.trim();
      const home = resolveOrgConnectionHome(orgKey) ?? undefined;
      if (!home) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: "Organization home is required to propose a source",
              }),
            },
          ],
        };
      }
      const preview = yield* sources.proposeSourceEffect({
        url,
        name: typeof o.name === "string" ? o.name : undefined,
        kind:
          typeof o.kind === "string"
            ? (o.kind as import("clawql-api/sources").CustomSourceKind)
            : undefined,
        id: typeof o.id === "string" ? o.id : undefined,
        dryRun: o.dryRun !== false,
        proposedBy,
        home,
        ...(sourcesProposeFetchForTests
          ? { unsafeFetchForTests: sourcesProposeFetchForTests }
          : {}),
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(preview, null, 2) }] };
    })
  );
}

/**
 * Lazy notify façade — keeps clawql-automation out of the cold import graph.
 * Wires execute deps on first use (tests + rare direct callers).
 */
export async function handleNotifyToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const auto = await import("clawql-automation/plugin");
  auto.configureAutomationPluginDeps({
    execute: (params) => handleClawqlExecuteToolInput(params),
  });
  return auto.handleNotifyToolInput(raw as Parameters<typeof auto.handleNotifyToolInput>[0]);
}

export async function getSlackNotifyOperationId(): Promise<string> {
  const auto = await import("clawql-automation/plugin");
  return auto.SLACK_NOTIFY_OPERATION_ID;
}

/** Zod shape for Core `console_link` (gated by CLAWQL_ENABLE_CONSOLE_LINK). */
export const consoleLinkToolZodShape = {
  path: z
    .string()
    .optional()
    .describe("Deep-link path under the console, e.g. activity/<id> or overview"),
  sessionId: z.string().optional().describe("MCP / API session id (defaults to CLAWQL_SESSION_ID)"),
  orgId: z.string().optional().describe("Optional org / tenant id (defaults to CLAWQL_ORG_ID)"),
} as const;

/** MCP `console_link` — returns an HTTPS deep link into the ClawQL console. */
export async function handleConsoleLinkToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  const o = (raw ?? {}) as Record<string, unknown>;
  const result = await Effect.runPromise(
    buildConsoleLinkEffect({
      path: typeof o.path === "string" ? o.path : undefined,
      sessionId: typeof o.sessionId === "string" ? o.sessionId : undefined,
      orgId: typeof o.orgId === "string" ? o.orgId : undefined,
    })
  );
  return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
}

function docsSearchToolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.CLAWQL_ENABLE_DOCS_SEARCH?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

const EXECUTE_PROGRAM_SOURCE_DESCRIPTION =
  "v0 JSON plan text (not free-form JS): " +
  '{ "v": 1, "mode": "parallel"|"sequential", "calls": [ ' +
  '{ "id": "A", "tool": "execute", "operationId": "...", "args": {} } | ' +
  '{ "tool": "search", "query": "..." } ], ' +
  '"proposals": [ { "id": "W1", "operationId": "...", "args": { "title": { "$ref": "A.result.title" } } } ] }. ' +
  "Calls are reads; proposals are writes the program returns but never runs. " +
  "$ref targets a read call (<id>.result.<path>) or an earlier proposal (<id>.args.<path> / <id>.result.<path>, " +
  "the latter filled when submitted) and must resolve to one string, number, boolean, or null. " +
  "Honesty: v0 plan runner; OpenCode vendor is next.";

/** Zod shape for optional Core `execute_program` (CLAWQL_ENABLE_PROGRAMS). */
export const executeProgramToolZodShape = {
  source: z.string().describe(EXECUTE_PROGRAM_SOURCE_DESCRIPTION),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Wall-clock timeout in ms (capped by CLAWQL_PROGRAM_MAX_TIMEOUT_MS)."),
} as const;

/** `execute_program` shape when CLAWQL_ENABLE_DURABLE_PROGRAMS=1: resume by programId. */
export const durableExecuteProgramToolZodShape = {
  source: z
    .string()
    .optional()
    .describe(
      `${EXECUTE_PROGRAM_SOURCE_DESCRIPTION} Required to start a program; omit it to resume ` +
        "one by programId (when given on resume it must match)."
    ),
  programId: z
    .string()
    .optional()
    .describe(
      "Durable program id (prog_…) from an earlier execute_program. With a journal: resume " +
        "it (journaled calls replay, not re-run). With source and an unused id: start a " +
        "program under that id. Omit to start a program under a new id."
    ),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Wall-clock timeout in ms for this attempt (capped by CLAWQL_PROGRAM_MAX_TIMEOUT_MS); " +
        "a timed-out program parks and can be resumed."
    ),
} as const;

/** Risk and catalog facts for an operationId, from the same spec execute runs against. */
function resolveProgramOperationEffect(operationId: string) {
  return Effect.gen(function* () {
    const load = yield* currentLoadSpecEffect;
    const { operations } = yield* Effect.tryPromise({
      try: () => load(),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    });
    const op = operations.find((o) => o.id === operationId);
    if (!op) return { found: false as const };
    return {
      found: true as const,
      policy: op.risk?.policy,
      risk: op.risk,
      operation: op,
    };
  });
}

/**
 * MCP host wiring: each program tool call goes through the same ExecuteService /
 * SearchService path as the Core MCP tools (gate, session IFC, audit), with
 * programId correlation recorded by the plan runner.
 */
async function makeMcpProgramHost(): Promise<import("clawql-api/program").ProgramHost> {
  const program = await loadProgramMod();
  return {
    execute: (input, _ctx) =>
      Effect.tryPromise({
        try: () =>
          getClawqlApi().run(
            Effect.gen(function* () {
              const execute = yield* ExecuteService;
              return yield* execute.execute(input);
            })
          ),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    search: (input, _ctx) =>
      Effect.tryPromise({
        try: () =>
          getClawqlApi().run(
            Effect.gen(function* () {
              const search = yield* SearchService;
              return yield* search.search(input);
            })
          ),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    resolveRisk: resolveProgramOperationEffect,
    // Session IFC labels live in process memory: a replayed read labels the session
    // again, whatever its outcome (an extra label only makes later writes stricter).
    replayed: (call) =>
      Effect.gen(function* () {
        if (call.tool !== "execute" || call.operationId === undefined) return;
        if (!(yield* sessionIfcEnabledEffect())) return;
        const info = yield* resolveProgramOperationEffect(call.operationId);
        if (!info.found) {
          return yield* Effect.fail(new Error(`Unknown operationId: ${call.operationId}`));
        }
        yield* accumulateSessionIfcReadEffect({ operation: info.operation, success: true });
      }),
    pendingStatus: (executionId) =>
      program.parkedMandateStatusEffect(executionId).pipe(Effect.provide(PendingExecutionLive)),
    // Claim-path §2 model_call — journaled via durable-runner; host hits inference gateway.
    modelCall: (input, ctx) =>
      Effect.tryPromise({
        try: async () => {
          const { getHostInferenceGateway } = await import("../http/inference-host.js");
          const response = await getHostInferenceGateway().complete({
            messages: [{ role: "user", content: input.prompt }],
            ...(input.model !== undefined ? { model: input.model } : {}),
            correlationId: ctx.programId,
          });
          return {
            text: response.content,
            model: response.model || input.model,
          };
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
  };
}

/**
 * MCP `execute_program` — JSON plan runner (ADR 0015 v0). With
 * CLAWQL_ENABLE_DURABLE_PROGRAMS=1 the program is journaled and resumable by `programId`.
 */
export async function handleExecuteProgramToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  const program = await loadProgramMod();
  const host = await makeMcpProgramHost();
  const o = (raw ?? {}) as Record<string, unknown>;
  const source = typeof o.source === "string" ? o.source : undefined;
  const timeoutMs =
    typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) ? o.timeoutMs : undefined;
  const sessionId =
    typeof o.sessionId === "string" ? o.sessionId : process.env.CLAWQL_SESSION_ID?.trim();
  const result = await Effect.runPromise(
    durableProgramsEnabled()
      ? program.executeDurableProgramEffect(
          {
            source,
            programId: typeof o.programId === "string" ? o.programId : undefined,
            timeoutMs,
            sessionId,
          },
          host
        )
      : program.runProgramEffect({ source: source ?? "", timeoutMs, sessionId }, host)
  );
  return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
}

/** Zod shape for optional Core `submit_program_proposals` (CLAWQL_ENABLE_PROGRAMS). */
export const submitProgramProposalsToolZodShape = {
  programId: z.string().describe("programId (prog_…) returned by execute_program"),
  proposals: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe(
      "result.proposals from execute_program. Omit while this server still holds the program; " +
        "when given for a stored program it must match exactly."
    ),
} as const;

/**
 * Proposals run through the same ExecuteService path as MCP `execute` (gate, risk,
 * session IFC, mandate park, audit). Parked leaves are only re-checked here: approval
 * stays with Review / `resume`.
 */
async function makeMcpProgramSubmitHost(): Promise<import("clawql-api/program").ProgramSubmitHost> {
  const program = await loadProgramMod();
  return {
    execute: (input, _ctx) =>
      Effect.tryPromise({
        try: () =>
          getClawqlApi().run(
            Effect.gen(function* () {
              const execute = yield* ExecuteService;
              return yield* execute.execute(input);
            })
          ),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    lookup: resolveProgramOperationEffect,
    pendingStatus: (executionId) =>
      program.parkedMandateStatusEffect(executionId).pipe(Effect.provide(PendingExecutionLive)),
  };
}

/** MCP `submit_program_proposals` — run a program's proposals through normal execute (ADR 0015). */
export async function handleSubmitProgramProposalsToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  const program = await loadProgramMod();
  const host = await makeMcpProgramSubmitHost();
  const o = (raw ?? {}) as Record<string, unknown>;
  const result = await Effect.runPromise(
    program.submitProgramProposalsEffect(
      {
        programId: typeof o.programId === "string" ? o.programId : "",
        proposals: o.proposals,
        sessionId:
          typeof o.sessionId === "string" ? o.sessionId : process.env.CLAWQL_SESSION_ID?.trim(),
      },
      host
    )
  );
  return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
}

/** Zod shape for optional Core `docs_search` (CLAWQL_ENABLE_DOCS_SEARCH). */
export const docsSearchToolZodShape = {
  query: z.string().describe("Search query over ClawQL documentation"),
  limit: z.number().int().min(1).max(20).optional().describe("Max hits (default 8)"),
} as const;

/** MCP `docs_search` — dedicated docs index search (also merged into Core `search` when index present). */
export async function handleDocsSearchToolInput(
  raw: unknown
): Promise<{ content: { type: "text"; text: string }[] }> {
  const o = (raw ?? {}) as Record<string, unknown>;
  const query = typeof o.query === "string" ? o.query : "";
  const limit = typeof o.limit === "number" && Number.isFinite(o.limit) ? o.limit : 8;
  const hits = await Effect.runPromise(searchClawqlDocsEffect(query, limit));
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ok: true,
          query,
          count: hits.length,
          results: hits.map((h) => ({
            kind: "doc" as const,
            url: h.url,
            href: `${h.baseUrl.replace(/\/$/, "")}${h.url.startsWith("/") ? h.url : `/${h.url}`}`,
            title: h.title,
            pageTitle: h.pageTitle ?? null,
            score: h.score,
            matchedOn: h.matchedOn,
          })),
        }),
      },
    ],
  };
}

/** Register MCP tools declared by composed plugins (Memory, Documents, Automation, Sandbox, Ouroboros, …). */
function registerPluginMcpTools(server: McpServer): void {
  for (const tool of getClawqlApi().listMcpTools()) {
    const handler = wrapRegisteredMcpToolHandler(tool.name, (args) =>
      tool.handler(args).then((result) => ({
        content: result.content.map((c) => ({ type: "text" as const, text: c.text })),
      }))
    );
    if (tool.description) {
      server.tool(tool.name, tool.description, tool.schema, handler);
    } else {
      server.tool(tool.name, tool.schema, handler);
    }
  }
}

export function registerTools(server: McpServer) {
  // Zod shapes are MCP SDK transport-only; Effect Schema decodes inside handlers.
  const registeredNames: string[] = [
    "search",
    "execute",
    "cache",
    "audit",
    "skills_list",
    "skills_get",
  ];

  server.tool(
    "search",
    searchToolZodShape,
    wrapRegisteredMcpToolHandler("search", handleClawqlSearchToolInput)
  );

  server.tool(
    "execute",
    executeToolZodShape,
    wrapRegisteredMcpToolHandler("execute", handleClawqlExecuteToolInput)
  );

  server.tool(
    "resume",
    "Decline a parked mandate execute (executionId from mandate_required). Decline-only — approve with `clawql resume <id>` or Review/console; agents cannot self-approve.",
    resumeToolZodShape,
    wrapRegisteredMcpToolHandler("resume", handleClawqlResumeToolInput)
  );
  registeredNames.push("resume");

  // Non-negotiable Core tools: register immediately after search/execute so optional branches
  // below cannot throw and skip cache/audit (#89 #75).
  server.tool(
    "cache",
    cacheToolZodShape,
    wrapRegisteredMcpToolHandler("cache", handleCacheToolInput)
  );
  server.tool(
    "audit",
    auditToolZodShape,
    wrapRegisteredMcpToolHandler("audit", handleAuditToolInput)
  );
  server.tool(
    "skills_list",
    skillsListToolZodShape,
    wrapRegisteredMcpToolHandler("skills_list", handleSkillsListToolInput)
  );
  server.tool(
    "skills_get",
    skillsGetToolZodShape,
    wrapRegisteredMcpToolHandler("skills_get", handleSkillsGetToolInput)
  );

  server.tool(
    "sources_propose",
    "Preview (default) or park a custom source proposal with operation-risk summary. Does not write sources.json until an operator approves via CLI (`clawql sources approve`) or console — never via MCP.",
    sourcesProposeToolZodShape,
    wrapRegisteredMcpToolHandler("sources_propose", handleSourcesProposeToolInput)
  );
  registeredNames.push("sources_propose");

  server.tool(
    "agent_chat_list_threads",
    "List Agent Chat threads the bound parent turn may see. Bound to the turn org and session.",
    agentChatListThreadsZodShape,
    wrapRegisteredMcpToolHandler("agent_chat_list_threads", handleAgentChatListThreadsToolInput)
  );
  server.tool(
    "agent_chat_start_child",
    "Start a child Agent Chat thread from the bound parent turn. The child inherits the parent repository and still requires approval. A child cannot start another child. A parent can start at most 8 child threads. A different repository is refused.",
    agentChatStartChildZodShape,
    wrapRegisteredMcpToolHandler("agent_chat_start_child", handleAgentChatStartChildToolInput)
  );
  server.tool(
    "agent_chat_prompt_child",
    "Send a prompt to a child of the bound parent turn. Child approvals stay on the child thread.",
    agentChatPromptChildZodShape,
    wrapRegisteredMcpToolHandler("agent_chat_prompt_child", handleAgentChatPromptChildToolInput)
  );
  server.tool(
    "agent_chat_wait_child",
    "Wait until a child of the bound parent turn leaves working, including waiting_approval.",
    agentChatWaitChildZodShape,
    wrapRegisteredMcpToolHandler("agent_chat_wait_child", handleAgentChatWaitChildToolInput)
  );
  registeredNames.push(
    "agent_chat_list_threads",
    "agent_chat_start_child",
    "agent_chat_prompt_child",
    "agent_chat_wait_child"
  );

  // ADR 0015 catalog win: Core deep link for non-ChatGPT clients (opt-in).
  // ChatGPT Apps still use clawql_console → ui://clawql/console when extensions attach.
  if (consoleLinkEnabled()) {
    server.tool(
      "console_link",
      "Return an HTTPS deep-link URL into the ClawQL console for the current session/org (Core alias of clawql_console).",
      consoleLinkToolZodShape,
      wrapRegisteredMcpToolHandler("console_link", handleConsoleLinkToolInput)
    );
    registeredNames.push("console_link");
  }

  // ADR 0015 plain proxy: thin execute alias for harnesses with their own catalog UX.
  // Spec: docs/specs/mcp/plain-proxy-mode-v0.1.md
  if (plainProxyEnabled()) {
    server.tool(
      "proxy_call",
      "Plain-proxy alias of execute for harnesses that already know operationId (same gate/risk/redaction/audit path). Enable with CLAWQL_ENABLE_PLAIN_PROXY=1 or CLAWQL_PLAIN_PROXY_KEY_GROUPS + CLAWQL_API_KEY_GROUP.",
      executeToolZodShape,
      wrapRegisteredMcpToolHandler("proxy_call", handleClawqlExecuteToolInput)
    );
    registeredNames.push("proxy_call");
  }

  // ADR 0015 program mode v0: read-only JSON plan runner (not full OpenCode interpreter).
  if (programsEnabled()) {
    if (durableProgramsEnabled()) {
      server.tool(
        "execute_program",
        "Run a read-only JSON plan of parallel/sequential search+execute calls in one round trip, durably (ADR 0015 v0 plan runner). Writes never run inside a program: list them in plan.proposals and they come back resolved (with $ref values filled and the argsHash a mandate would bind) for submit_program_proposals or plain execute. Each completed call is journaled (fsync) before the program moves on; a timed-out program, or one cut off when its server process stopped, resumes with execute_program { programId } from the same journal directory: journaled calls replay and are not re-run, and a non-read call (risk policy allow) in flight when it stopped resumes as outcome_unknown. Honesty: the durable journal is a celld-shaped file (JSONL) stand-in until the celld pin hosts the isolate; not free-form JS. Enabled by CLAWQL_ENABLE_DURABLE_PROGRAMS=1.",
        durableExecuteProgramToolZodShape,
        wrapRegisteredMcpToolHandler("execute_program", handleExecuteProgramToolInput)
      );
    } else {
      server.tool(
        "execute_program",
        "Run a read-only JSON plan of parallel/sequential search+execute calls in one round trip (ADR 0015 v0 plan runner; OpenCode vendor is next). Writes never run inside a program: list them in plan.proposals and they come back resolved (with $ref values filled and the argsHash a mandate would bind) for submit_program_proposals or plain execute. Enable with CLAWQL_ENABLE_PROGRAMS=1.",
        executeProgramToolZodShape,
        wrapRegisteredMcpToolHandler("execute_program", handleExecuteProgramToolInput)
      );
    }
    registeredNames.push("execute_program");
    server.tool(
      "submit_program_proposals",
      "Run the proposals an execute_program call returned, in plan order, each through the normal execute path (gate, risk, session IFC, mandate park, audit) — not atomic. Fills <id>.result refs from earlier proposals' results. Each leaf ends ran, failed, dropped, or pending (e.g. mandate_required); call again with the same programId after approving in Review to continue — settled leaves never run twice.",
      submitProgramProposalsToolZodShape,
      wrapRegisteredMcpToolHandler(
        "submit_program_proposals",
        handleSubmitProgramProposalsToolInput
      )
    );
    registeredNames.push("submit_program_proposals");
  }

  // ADR 0015: dedicated docs search (Core `search` also merges kind:doc when an index exists).
  if (docsSearchToolEnabled()) {
    server.tool(
      "docs_search",
      "Search ClawQL documentation (kind:doc). Prefer Core search when you also need operations/skills; use this for docs-only.",
      docsSearchToolZodShape,
      wrapRegisteredMcpToolHandler("docs_search", handleDocsSearchToolInput)
    );
    registeredNames.push("docs_search");
  }

  registerPluginMcpTools(server);
  for (const tool of getClawqlApi().listMcpTools()) {
    registeredNames.push(tool.name);
  }

  if (resolvePluginCompositionFlags().enableChatgptExtensions) {
    // ChatGPT-only surfaces: settings always; UI tools when host supports MCP Apps.
    // Non-ChatGPT clients still connect — UI tools use app-only visibility / capability omit.
    // Requires {@link wireOptionalToolDeps} (async factory) so the package is not a static import.
    if (chatgptExtensionsMod) {
      const attached = chatgptExtensionsMod.attachChatgptExtensions(server);
      if (attached.attached) {
        registeredNames.push(
          "clawql_settings_read",
          "clawql_settings_update",
          "clawql_mentions_search",
          "clawql_evidence",
          "clawql_console",
          "clawql_open_file"
        );
      }
    } else {
      console.error(
        "[tools] enableChatgptExtensions but wireOptionalToolDeps() was not awaited — ChatGPT extensions skipped"
      );
    }
  }

  if (resolvePluginCompositionFlags().enableMemory) {
    if (memorySyncMod) {
      server.tool(
        "memory_sync",
        memorySyncMod.memorySyncToolSchema,
        wrapRegisteredMcpToolHandler("memory_sync", memorySyncMod.handleMemorySyncToolInput)
      );
      registeredNames.push("memory_sync");
    } else {
      console.error(
        "[tools] enableMemory but wireOptionalToolDeps() was not awaited — memory_sync skipped"
      );
    }
  }

  // Capability lifecycle default-on: seed unbound sessions with tools actually
  // live on this process (optional notify/onyx/schedule included when registered).
  noteProcessRegisteredCapabilityTools(registeredNames);
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function resolveIntrospectionFilePath(): string | null {
  const explicit = process.env.CLAWQL_INTROSPECTION_PATH?.trim();
  if (explicit) {
    return isAbsolute(explicit) ? explicit : resolvePath(process.cwd(), explicit);
  }
  const prov = process.env.CLAWQL_PROVIDER?.trim();
  if (prov) {
    const p = resolveBundledProvider(prov);
    if (p && "bundledIntrospectionPath" in p && p.bundledIntrospectionPath) {
      return resolvePath(getPackageRoot(), p.bundledIntrospectionPath);
    }
  }
  return null;
}

async function tryLoadIntrospectionFromDisk(): Promise<{
  query: GraphQLFieldInfo[];
  mutation: GraphQLFieldInfo[];
} | null> {
  const introPath = resolveIntrospectionFilePath();
  if (!introPath) return null;
  try {
    const text = await readFile(introPath, "utf-8");
    const data = JSON.parse(text) as {
      __schema: {
        queryType: {
          fields: Array<{ name: string; args: Array<{ name: string }> }>;
        };
        mutationType: {
          fields: Array<{ name: string; args: Array<{ name: string }> }>;
        } | null;
      };
    };
    console.error(`[tools] Using pregenerated GraphQL introspection (disk): ${introPath}`);
    return {
      query: data.__schema.queryType.fields.map((f) => ({
        name: f.name,
        args: f.args.map((a) => a.name),
      })),
      mutation: (data.__schema.mutationType?.fields ?? []).map((f) => ({
        name: f.name,
        args: f.args.map((a) => a.name),
      })),
    };
  } catch {
    return null;
  }
}

// Narrow test surface for critical path helper behavior.
export const __testUtils = {
  operationIdToGraphQLName,
  operationIdToRunStyleName,
  normalizeArgsForField,
  capturePathParams,
  buildVarDeclarations,
  buildVarArgs,
  discoveryTypeToGraphQL,
  defaultFields,
  projectRestByFields,
  executeOutputFields,
};
