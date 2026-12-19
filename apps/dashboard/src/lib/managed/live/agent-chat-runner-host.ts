/**
 * Track D2 — prefer an external console↔runner host; label local CLI fallback.
 *
 * The console never owns process supervision when a runner is reachable.
 * Reachability is gated by CLAWQL_AGENT_CHAT_RUNNER_URL (HTTP health probe).
 */
import { hostname } from "node:os";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  encodeSessionEnvelopeSync,
  type ConsoleToRunnerEvent,
  type RunnerKind,
  type SessionEnvelope,
} from "clawql-agents";
import { Effect } from "effect";

import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";

export type AgentChatRunnerHostBinding = {
  readonly runnerKind: RunnerKind;
  readonly hostLabel: string;
  readonly runnerBaseUrl: string | null;
};

function truthy(raw: string | undefined): boolean {
  if (!raw) return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function resolveAgentChatRunnerBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (truthy(env.CLAWQL_AGENT_CHAT_RUNNER_DISABLED)) return null;
  const raw = env.CLAWQL_AGENT_CHAT_RUNNER_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function localFallbackHostLabel(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLAWQL_AGENT_CHAT_LOCAL_HOST_LABEL?.trim();
  if (override) return override;
  try {
    return `local-cli@${hostname()}`;
  } catch {
    return "local-cli";
  }
}

export { formatAgentChatHostBadge } from "@/lib/managed/agent-chat-host-view";

export const probeAgentChatRunnerEffect = (input: {
  readonly baseUrl: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<{ readonly ok: boolean; readonly hostLabel: string | null }, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const timeoutMs = Math.max(200, Number(env.CLAWQL_AGENT_CHAT_RUNNER_PROBE_MS ?? "") || 1500);
    const fetchImpl = input.fetchImpl ?? fetch;
    return yield* Effect.promise(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(`${input.baseUrl}/health`, {
          method: "GET",
          signal: controller.signal,
        });
        if (!res.ok) return { ok: false as const, hostLabel: null };
        const contentType = res.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const body = (await res.json()) as { hostLabel?: unknown };
          const hostLabel =
            typeof body.hostLabel === "string" && body.hostLabel.trim()
              ? body.hostLabel.trim()
              : null;
          return { ok: true as const, hostLabel };
        }
        return { ok: true as const, hostLabel: null };
      } catch {
        return { ok: false as const, hostLabel: null };
      } finally {
        clearTimeout(timer);
      }
    });
  });

/**
 * Prefer a reachable runner. Otherwise bind the console's local CLI fallback.
 */
export const resolveAgentChatRunnerHostEffect = (input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly prefer?: "runner" | "local_fallback";
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<AgentChatRunnerHostBinding, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const prefer = input.prefer ?? "runner";
    if (prefer === "runner" && !resolveAgentChatRunnerBaseUrl(env)) {
      yield* Effect.promise(() => ensureDefaultAgentChatRunner(env));
    }
    const baseUrl = resolveAgentChatRunnerBaseUrl(env);
    if (prefer === "runner" && baseUrl) {
      const probe = yield* probeAgentChatRunnerEffect({
        baseUrl,
        env,
        fetchImpl: input.fetchImpl,
      });
      if (probe.ok) {
        return {
          runnerKind: "remote" as const,
          hostLabel: probe.hostLabel ?? new URL(baseUrl).host,
          runnerBaseUrl: baseUrl,
        };
      }
    }
    return {
      runnerKind: "local_fallback" as const,
      hostLabel: localFallbackHostLabel(env),
      runnerBaseUrl: null,
    };
  });

export const postConsoleRunnerEnvelopeEffect = (input: {
  readonly baseUrl: string;
  readonly envelope: SessionEnvelope;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<readonly SessionEnvelope[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const timeoutMs = Math.max(
      500,
      Number(env.CLAWQL_AGENT_CHAT_RUNNER_TIMEOUT_MS ?? "") || 30_000
    );
    const fetchImpl = input.fetchImpl ?? fetch;
    const runnerSecret = env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN?.trim() ?? "";
    if (!runnerSecret) {
      return yield* Effect.fail(
        new Error("CLAWQL_AGENT_CHAT_RUNNER_TOKEN is required to call the console runner.")
      );
    }
    const orgId = input.orgId.trim();
    if (!orgId) {
      return yield* Effect.fail(new Error("Runner request is missing orgId."));
    }
    const { mintAgentChatRunnerTokenEffect } = yield* Effect.promise(() => import("clawql-auth"));
    const minted = yield* mintAgentChatRunnerTokenEffect({
      orgId,
      sessionId: input.envelope.sessionId,
      env,
    }).pipe(Effect.mapError((cause) => new Error(cause.reason ?? "runner credential mint failed")));
    const body = encodeSessionEnvelopeSync(input.envelope);
    const raw = yield* Effect.tryPromise({
      try: async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetchImpl(`${input.baseUrl}/v1/session`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${runnerSecret}`,
              "x-clawql-runner-credential": minted.accessToken,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!res.ok) {
            throw new Error(`Runner HTTP ${res.status}`);
          }
          return (await res.json()) as unknown;
        } finally {
          clearTimeout(timer);
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const list = Array.isArray(raw) ? raw : [raw];
    const decoded: SessionEnvelope[] = [];
    for (const item of list) {
      const next = decodeSessionEnvelopeSync(item);
      if (next.direction !== "runner_to_console") {
        return yield* Effect.fail(new Error("Runner returned a non-runner envelope"));
      }
      decoded.push(next);
    }
    return decoded;
  });

/**
 * Track D4 — reattach to a remote runner session after the browser reconnects.
 * `lastSeq: null` asks the runner for a catch-up dump from the beginning.
 */
export const attachConsoleRunnerSessionEffect = (input: {
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly orgId: string;
  readonly lastSeq?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<readonly SessionEnvelope[], Error> =>
  postConsoleRunnerEnvelopeEffect({
    baseUrl: input.baseUrl,
    orgId: input.orgId,
    envelope: {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: input.sessionId,
      seq: 0,
      at: new Date().toISOString(),
      event: {
        type: "session.attach",
        lastSeq: input.lastSeq ?? null,
      },
    },
    env: input.env,
    fetchImpl: input.fetchImpl,
  });

/** Post cancel / close / permission.decide when a remote runner owns the ACP child. */
export const postRemoteRunnerControlEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly event: ConsoleToRunnerEvent;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const host = yield* resolveAgentChatRunnerHostEffect({ env: input.env });
    if (host.runnerKind !== "remote" || !host.runnerBaseUrl) return;
    yield* postConsoleRunnerEnvelopeEffect({
      baseUrl: host.runnerBaseUrl,
      orgId: input.orgId,
      envelope: {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: input.sessionId,
        seq: 0,
        at: new Date().toISOString(),
        event: input.event,
      },
      env: input.env,
      fetchImpl: input.fetchImpl,
    });
  });
