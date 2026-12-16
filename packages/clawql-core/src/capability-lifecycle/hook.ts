/**
 * Blocking pre-execute hook enforcing three-bucket reachability (§3.5).
 * Factory accepts a Layer for SessionCatalog + PromotionStore so the
 * LifecycleHook handler R stays WormAuditSink-compatible.
 */

import { Effect, type Layer } from "effect";
import type {
  HookContext,
  HookResult,
  LifecycleHook,
  WormAuditSink,
} from "../plugin/provider-types.js";
import { ensureSessionCatalogBound } from "./catalog-bootstrap.js";
import { evaluateExecuteReachability } from "./execute-reachability.js";
import type { SessionCatalogService } from "./session-catalog.js";
import type { PromotionStore } from "./promotion-store.js";

export type CapabilityCatalogServices = SessionCatalogService | PromotionStore;

export type CapabilityReachabilityHookOptions = {
  readonly hookId?: string;
  readonly resolveSessionId?: (ctx: HookContext) => string;
  readonly resolveTargetTool?: (ctx: HookContext) => string | undefined;
  /** Layer providing SessionCatalogService + PromotionStore (not WormAuditSink). */
  readonly catalogLayer: Layer.Layer<CapabilityCatalogServices, never, never>;
};

function defaultTargetTool(ctx: HookContext): string | undefined {
  // Three-bucket identity is the MCP tool (`execute`, `memory_ingest`, …).
  // Inner execute() operationIds are arguments, not catalog tool names.
  if (ctx.toolName) return ctx.toolName;
  const args = ctx.args as Record<string, unknown> | undefined;
  if (!args) return undefined;
  const inner =
    (typeof args.tool === "string" && args.tool) ||
    (typeof args.name === "string" && args.name) ||
    (typeof args.toolName === "string" && args.toolName);
  return inner || undefined;
}

export function createCapabilityReachabilityHook(
  options: CapabilityReachabilityHookOptions
): LifecycleHook {
  const resolveSessionId = options.resolveSessionId ?? ((ctx) => ctx.session.id);
  const resolveTarget = options.resolveTargetTool ?? defaultTargetTool;

  return {
    id: options.hookId ?? "capability-lifecycle-three-bucket",
    scope: "tool",
    event: "pre-execute",
    toolPattern: ".*",
    blocking: true,
    handler: (ctx: HookContext): Effect.Effect<HookResult, Error, WormAuditSink> =>
      Effect.gen(function* () {
        const toolName = resolveTarget(ctx);
        if (!toolName) {
          // Fail closed: cannot evaluate three-bucket rule without a target tool.
          return {
            allow: false,
            denyReason: "CAPABILITY_WRITE_INTERCEPTED: missing tool name for reachability check",
          } satisfies HookResult;
        }
        const sessionId = resolveSessionId(ctx);
        // Lazy bootstrap: bind session_catalog∩S from ATR tokens (or default seed)
        // before the three-bucket check so default-on MCP does not fail-closed on
        // unbound sessions that still carry a declared / seeded scope.
        const atrTokens = [...ctx.session.atrScope];
        yield* ensureSessionCatalogBound({
          sessionId,
          atrTokens,
        }).pipe(
          Effect.provide(options.catalogLayer),
          Effect.catchTag("SessionCatalogError", (err) =>
            err.reason.includes("already bound") ? Effect.void : Effect.void
          )
        );
        const decision = yield* evaluateExecuteReachability({
          sessionId,
          toolName,
          interceptKind: "invoke",
        }).pipe(Effect.provide(options.catalogLayer));

        if (decision.allow) {
          return {
            allow: true,
            meta: { capabilityBucket: decision.bucket },
          } satisfies HookResult;
        }
        return {
          allow: false,
          denyReason: `CAPABILITY_WRITE_INTERCEPTED: ${decision.reason}`,
          meta: {
            interceptKind: decision.interceptKind,
            disposition: decision.disposition,
          },
        } satisfies HookResult;
      }),
  };
}
