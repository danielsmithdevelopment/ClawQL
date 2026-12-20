/**
 * Known runner hosts for the console sidebar. Health is a probe, never assumed.
 */
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type AgentChatRunnerHostRow = {
  readonly id: string;
  readonly label: string;
  readonly url: string;
};

function normalizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export const listAgentChatRunnerHostsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly AgentChatRunnerHostRow[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-runners.json"],
      env,
    }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)));
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const rows = Array.isArray(parsed?.hosts) ? parsed.hosts : [];
    const hosts: AgentChatRunnerHostRow[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const item = row as Record<string, unknown>;
      const url = typeof item.url === "string" ? normalizeUrl(item.url) : null;
      const label = typeof item.label === "string" ? item.label.trim() : "";
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!url || !label || !id) continue;
      hosts.push({ id, label, url });
    }
    const configured = env.CLAWQL_AGENT_CHAT_RUNNER_URL?.trim();
    const configuredUrl = configured ? normalizeUrl(configured) : null;
    if (configuredUrl && !hosts.some((host) => host.url === configuredUrl)) {
      hosts.unshift({ id: "configured", label: "Configured runner", url: configuredUrl });
    }
    return hosts;
  });

export const addAgentChatRunnerHostEffect = (input: {
  readonly orgId: string;
  readonly label: string;
  readonly url: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRunnerHostRow, Error> =>
  Effect.gen(function* () {
    const url = normalizeUrl(input.url);
    const label = input.label.trim();
    if (!url || !label)
      return yield* Effect.fail(new Error("Runner label and http(s) URL are required."));
    const env = input.env ?? process.env;
    const listed = yield* listAgentChatRunnerHostsEffect({ orgId: input.orgId, env });
    const created = { id: `host_${Date.now().toString(16)}`, label, url };
    const path = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-runners.json"],
      env,
    }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)));
    yield* Effect.tryPromise({
      try: () =>
        writeJsonObjectFileAtomic(
          path,
          { version: 1, hosts: [...listed.filter((host) => host.id !== "configured"), created] },
          { mode: 0o600 }
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return created;
  });

export async function probeAgentChatRunnerHosts(
  hosts: readonly AgentChatRunnerHostRow[]
): Promise<readonly (AgentChatRunnerHostRow & { readonly reachable: boolean })[]> {
  return Promise.all(
    hosts.map(async (host) => {
      try {
        const res = await fetch(`${host.url}/health`, { signal: AbortSignal.timeout(800) });
        return { ...host, reachable: res.ok };
      } catch {
        return { ...host, reachable: false };
      }
    })
  );
}
