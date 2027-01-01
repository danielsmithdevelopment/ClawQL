/**
 * Boot process clawql-audit WORM + register host sinks (memory; auth sink exported).
 * Call once at MCP/HTTP process start. Hash-chained local WORM is on by default;
 * set `CLAWQL_WORM_ENABLED=0` to disable.
 *
 * `clawql-audit` is dynamic-imported so WORM-off Ready (equal-arm) never evaluates
 * cbor/qrcode/raptorq/S3.
 */

import { createRequire } from "node:module";
import { bootHostWormEffect } from "clawql-api";
import { getMcpRequestContext, onProcessStop } from "clawql-core";
import { Effect } from "effect";

const requireFromHere = createRequire(import.meta.url);

type ClawqlAudit = typeof import("clawql-audit");

let memoryUnsub: (() => void) | undefined;
let removeStopTask: (() => void) | undefined;
let booted = false;
let auditMod: ClawqlAudit | null = null;

function copyMemoryEvents(audit: ClawqlAudit): void {
  try {
    const { registerMemoryWormSink } = requireFromHere(
      "clawql-memory/okf"
    ) as typeof import("clawql-memory/okf");
    memoryUnsub = registerMemoryWormSink(audit.createMemoryWormSink());
  } catch {
    /* memory package optional */
  }
}

async function loadAudit(): Promise<ClawqlAudit> {
  if (auditMod) return auditMod;
  auditMod = await import("clawql-audit");
  return auditMod;
}

/**
 * Best-effort boot. Safe when WORM is disabled. Idempotent.
 * Prefer {@link ensureProcessWormHostBootedEffect} for Effect callers.
 *
 * Loads `clawql-memory/okf` only when the trail actually boots — keep slim
 * listen (memory=off, WORM off) off the embedding / ONNX graph.
 */
export function ensureProcessWormHostBootedEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    if (booted) return;

    // Regulated profile: compose fail-closed controls before WORM / plugins (audit 3.05).
    if (tierIsRegulated(env)) {
      const { applyRegulatedProfileEnvEffect } = yield* Effect.promise(
        () => import("./regulated-profile.js")
      );
      yield* applyRegulatedProfileEnvEffect(env);
    }

    // Do not set `booted` when this fails: the operator can fix the settings and try again.
    if (!(yield* bootHostWormEffect(env))) {
      booted = true;
      return;
    }
    const audit = yield* Effect.promise(() => loadAudit());
    audit.setProcessWormCallerResolver?.(() => {
      const ctx = getMcpRequestContext();
      return ctx ? { orgId: ctx.orgId ?? ctx.tenantId, actor: ctx.sub } : undefined;
    });
    copyMemoryEvents(audit);
    removeStopTask = onProcessStop("flush", "audit entries for the remote store", () =>
      Effect.runPromise(audit.sendPendingProcessWormEntriesEffect())
    );
    booted = true;
  });
}

function tierIsRegulated(env: NodeJS.ProcessEnv): boolean {
  return env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";
}

/** Promise façade for MCP/HTTP process start. */
export async function ensureProcessWormHostBooted(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return Effect.runPromise(ensureProcessWormHostBootedEffect(env));
}

/** AuthEventSink for createAuth({ authEventSink }) — no-ops until trail is booted. */
export async function getProcessWormAuthEventSink() {
  const audit = await loadAudit();
  return audit.createAuthEventWormSink();
}

export function disposeProcessWormHostEffect(): Effect.Effect<void> {
  return Effect.gen(function* () {
    memoryUnsub?.();
    memoryUnsub = undefined;
    removeStopTask?.();
    removeStopTask = undefined;
    booted = false;
    if (!auditMod) return;
    yield* auditMod.stopProcessWormEffect();
  });
}

/** Promise façade for process shutdown. */
export async function disposeProcessWormHost(): Promise<void> {
  return Effect.runPromise(disposeProcessWormHostEffect());
}
