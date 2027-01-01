/**
 * Lazy session-catalog bootstrap for MCP / host pre-execute (§3.5).
 *
 * When no catalog is bound yet, seed tools = atrScope from:
 *   1. Explicit ATR tokens on the call (JWT / host), else
 *   2. CLAWQL_CAPABILITY_SESSION_SEED (comma-separated), else
 *   3. DEFAULT_CAPABILITY_SESSION_SEED ∪ process-registered MCP tools
 *
 * Hosts call {@link noteProcessRegisteredCapabilityTools} after MCP `registerTools`
 * so optional tools that are actually live on this process are seeded without
 * stuffing every optional into the DEFAULT list (fail-closed for unregistered).
 *
 * Catalog stays frozen after bind — widen only via explicit rebind.
 */

import { Context, Effect, Layer } from "effect";
import { SessionCatalogError, SessionCatalogService } from "./session-catalog.js";
import type { SessionCatalog } from "./types.js";

/**
 * Capabilities agents are never issued — human/operator-only paths.
 * Filtered from session seed even if env or process registration lists them.
 */
export const AGENT_NEVER_ISSUED_CAPABILITIES: readonly string[] = [
  "sources_approve",
  "supabase_verify_session",
  "supabase_checkout_handoff",
];

const AGENT_NEVER_ISSUED = new Set<string>(AGENT_NEVER_ISSUED_CAPABILITIES);

function omitAgentNeverIssued(names: readonly string[]): string[] {
  return [
    ...new Set(names.map((t) => t.trim()).filter((t) => Boolean(t) && !AGENT_NEVER_ISSUED.has(t))),
  ];
}

/**
 * Default seed when ATR tokens are absent — Core MCP surface that is always
 * (or commonly) registered. Operators expand via CLAWQL_CAPABILITY_SESSION_SEED
 * or real ATR claims. Process-registered tools (see noteProcessRegisteredCapabilityTools)
 * are unioned when neither ATR nor SESSION_SEED is set.
 *
 * `memory_sync` stays: it is a Cloud Agent vault-reconcile job, not a human gate.
 * `sources_approve` is never seeded — approval is CLI/console/phone under operator credentials.
 */
export const DEFAULT_CAPABILITY_SESSION_SEED: readonly string[] = [
  "search",
  "execute",
  "cache",
  "audit",
  "skills_list",
  "skills_get",
  "sources_propose",
  "memory_recall",
  "memory_ingest",
  "memory_sync",
  "clawql_think",
  "ouroboros_create_seed_from_document",
  "ouroboros_run_evolutionary_loop",
  "ouroboros_get_lineage_status",
  "ouroboros_measure_drift",
];

/** Process-local MCP tool names published by the host after registerTools. */
const processRegisteredTools = new Set<string>();

export class CapabilityProcessToolSurface extends Context.Service<
  CapabilityProcessToolSurface,
  {
    readonly note: (names: readonly string[]) => Effect.Effect<void>;
    readonly list: () => Effect.Effect<readonly string[]>;
    readonly clear: () => Effect.Effect<void>;
  }
>()("clawql/CapabilityProcessToolSurface") {}

export function makeCapabilityProcessToolSurface(): Context.Service.Shape<
  typeof CapabilityProcessToolSurface
> {
  return {
    note: (names) =>
      Effect.sync(() => {
        for (const n of omitAgentNeverIssued(names)) {
          processRegisteredTools.add(n);
        }
      }),
    list: () => Effect.sync(() => [...processRegisteredTools]),
    clear: () =>
      Effect.sync(() => {
        processRegisteredTools.clear();
      }),
  };
}

export const CapabilityProcessToolSurfaceLive: Layer.Layer<CapabilityProcessToolSurface> =
  Layer.succeed(CapabilityProcessToolSurface, makeCapabilityProcessToolSurface());

/**
 * Host boundary after MCP registerTools — records tools that are live on this process.
 * Forced sync edge for the MCP registration façade.
 */
export function noteProcessRegisteredCapabilityTools(names: readonly string[]): void {
  Effect.runSync(makeCapabilityProcessToolSurface().note(names));
}

/** Test helper — drop process tool surface between cases. */
export function clearProcessRegisteredCapabilityToolsForTests(): void {
  Effect.runSync(makeCapabilityProcessToolSurface().clear());
}

/** ATR family tokens issued on API keys (`execute` / `search` / `memory` / `read`). */
function toolMatchesAtrFamily(toolName: string, family: string): boolean {
  if (family === "*" || family === toolName) return true;
  // Same core tools the ATR check allows for any non-empty key scope.
  if (
    toolName === "cache" ||
    toolName === "docs_search" ||
    toolName === "audit" ||
    toolName === "resume" ||
    toolName === "console_link" ||
    toolName.startsWith("skills_")
  ) {
    return true;
  }
  if (family === "execute") {
    return toolName === "execute" || toolName.startsWith("execute_") || toolName === "proxy_call";
  }
  if (family === "search") return toolName === "search" || toolName.startsWith("search_");
  if (family === "memory") return toolName.startsWith("memory_") || toolName === "read_around";
  if (family === "read") {
    return (
      toolName === "search" ||
      toolName.startsWith("search_") ||
      toolName.startsWith("memory_") ||
      toolName === "read_around" ||
      toolName.startsWith("skills_") ||
      toolName === "audit" ||
      toolName === "cache"
    );
  }
  if (family === "data") return toolName.startsWith("data_") || toolName === "clawql_sql";
  if (family === "documents") {
    return (
      toolName.startsWith("inspect_") ||
      toolName.startsWith("extract_") ||
      toolName.startsWith("convert_") ||
      toolName.startsWith("classify_")
    );
  }
  return false;
}

function expandAtrTokensToTools(atrTokens: readonly string[]): string[] {
  const universe = omitAgentNeverIssued([
    ...DEFAULT_CAPABILITY_SESSION_SEED,
    ...processRegisteredTools,
  ]);
  if (atrTokens.includes("*")) return universe;
  const families = new Set(atrTokens.map((t) => t.trim()).filter(Boolean));
  const expanded = universe.filter((tool) =>
    [...families].some((family) => toolMatchesAtrFamily(tool, family))
  );
  // Keep explicit tool names even if they are outside the default universe.
  for (const token of families) {
    if (
      !["execute", "search", "memory", "read", "data", "documents", "web", "core"].includes(token)
    ) {
      expanded.push(token);
    }
  }
  return omitAgentNeverIssued(expanded);
}

export function resolveCapabilitySessionSeed(
  atrTokens?: readonly string[] | null
): Effect.Effect<readonly string[]> {
  return Effect.sync(() => {
    if (atrTokens && atrTokens.length > 0) {
      return expandAtrTokensToTools(atrTokens);
    }
    const fromEnv = process.env.CLAWQL_CAPABILITY_SESSION_SEED?.trim();
    if (fromEnv) {
      return omitAgentNeverIssued(fromEnv.split(","));
    }
    return omitAgentNeverIssued([...DEFAULT_CAPABILITY_SESSION_SEED, ...processRegisteredTools]);
  });
}

export class CapabilityCatalogBootstrap extends Context.Service<
  CapabilityCatalogBootstrap,
  {
    /**
     * Bind catalog if missing. Idempotent. Returns the bound (or existing) catalog.
     */
    readonly ensureBound: (args: {
      readonly sessionId: string;
      readonly atrTokens?: readonly string[] | null;
    }) => Effect.Effect<SessionCatalog, SessionCatalogError>;
  }
>()("clawql/CapabilityCatalogBootstrap") {}

export function makeCapabilityCatalogBootstrap(
  catalogs: Context.Service.Shape<typeof SessionCatalogService>
): Context.Service.Shape<typeof CapabilityCatalogBootstrap> {
  return {
    ensureBound: (args) =>
      Effect.gen(function* () {
        const existing = yield* catalogs.get(args.sessionId);
        if (existing) return existing;
        const seed = yield* resolveCapabilitySessionSeed(args.atrTokens);
        const tools = new Set(seed);
        return yield* catalogs.bind({
          sessionId: args.sessionId,
          tools,
          atrScope: tools,
          boundAt: new Date().toISOString(),
          rebindGeneration: 0,
        });
      }),
  };
}

export const CapabilityCatalogBootstrapLive: Layer.Layer<
  CapabilityCatalogBootstrap,
  never,
  SessionCatalogService
> = Layer.effect(
  CapabilityCatalogBootstrap,
  Effect.gen(function* () {
    const catalogs = yield* SessionCatalogService;
    return makeCapabilityCatalogBootstrap(catalogs);
  })
);

/**
 * Ensure bound using an already-provided SessionCatalogService (hook path).
 * Does not require the CapabilityCatalogBootstrap tag.
 */
export function ensureSessionCatalogBound(args: {
  readonly sessionId: string;
  readonly atrTokens?: readonly string[] | null;
}): Effect.Effect<SessionCatalog, SessionCatalogError, SessionCatalogService> {
  return Effect.gen(function* () {
    const catalogs = yield* SessionCatalogService;
    const existing = yield* catalogs.get(args.sessionId);
    if (existing) return existing;
    const seed = yield* resolveCapabilitySessionSeed(args.atrTokens);
    const tools = new Set(seed);
    return yield* catalogs.bind({
      sessionId: args.sessionId,
      tools,
      atrScope: tools,
      boundAt: new Date().toISOString(),
      rebindGeneration: 0,
    });
  });
}
