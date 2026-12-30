/**
 * MCP sessions that work on every hosted gateway.
 *
 * A gateway keeps its MCP transports and session labels in memory. Behind a load
 * balancer the next request can reach another gateway, which must know three things
 * before it answers: that the session is open, who opened it, and which data labels
 * (untrusted, local-only) the session already carries. Without the labels, moving to
 * another gateway would drop the limits those labels put on tools.
 *
 * The record lives in the shared Postgres state, under the company that opened the
 * session. Only hashes of the session id and of the owner are stored.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import { getSessionLabelsSync, accumulateSessionLabelsSync, isHostedGatewayMode } from "clawql-api";
import {
  getMcpRequestContext,
  readJsonObjectFile,
  resolveStateHome,
  stateDatabaseUrl,
  tenantScopedSessionId,
  updateJsonObject,
} from "clawql-core";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { mcpSessionOwnerKey, type McpSessionClaims } from "./mcp-session-owner.js";

/** Limit for sessions that never expire by idle time (`CLAWQL_MCP_SESSION_IDLE_MS=0`). */
const MAX_IDLE_MS = 24 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 60_000;
export const SHARED_MCP_SESSIONS_PER_ORG = 1000;
export const MCP_SESSION_LABELS_UNSAVED_MESSAGE =
  "This session's data labels could not be saved, so the result was withheld. Try again.";

type SharedSession = {
  readonly owner: string;
  readonly labels: readonly string[];
  readonly lastUsedAt: number;
};

export type SharedSessionLookup =
  | { readonly status: "owner"; readonly labels: readonly string[] }
  | { readonly status: "foreign" }
  | { readonly status: "unknown" };

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function asSession(value: unknown): SharedSession | null {
  const row = value as Partial<SharedSession> | null;
  if (typeof row?.owner !== "string" || typeof row.lastUsedAt !== "number") return null;
  if (!Array.isArray(row.labels) || row.labels.some((label) => typeof label !== "string")) {
    return null;
  }
  return { owner: row.owner, labels: row.labels, lastUsedAt: row.lastUsedAt };
}

export class McpSharedSessions {
  readonly #env: NodeJS.ProcessEnv;
  readonly #idleMs: number;
  /** Labels already saved, so that a request with no new label writes nothing. */
  readonly #saved = new Map<string, ReadonlySet<string>>();

  constructor(idleMs: number, env: NodeJS.ProcessEnv) {
    this.#env = env;
    this.#idleMs = idleMs > 0 ? Math.min(idleMs, MAX_IDLE_MS) : MAX_IDLE_MS;
  }

  async open(sessionId: string, claims: McpSessionClaims | undefined): Promise<void> {
    const owner = mcpSessionOwnerKey(claims, this.#env);
    const path = this.#path(claims);
    if (!owner || !path) throw new Error("MCP session has no company and user or key");
    await this.#update(path, (sessions, now) => {
      sessions.set(sha256(sessionId), { owner: sha256(owner), labels: [], lastUsedAt: now });
    });
  }

  /** The caller's own company is the only place searched, so another company sees "unknown". */
  async lookup(
    sessionId: string,
    claims: McpSessionClaims | undefined
  ): Promise<SharedSessionLookup> {
    const owner = mcpSessionOwnerKey(claims, this.#env);
    const path = this.#path(claims);
    if (!owner || !path) return { status: "unknown" };
    const key = sha256(sessionId);
    const now = Date.now();
    const session = asSession((await readJsonObjectFile(path, this.#env))?.[key]);
    if (!session || this.#expired(session, now)) {
      this.#saved.delete(key);
      return { status: "unknown" };
    }
    if (session.owner !== sha256(owner)) return { status: "foreign" };
    if (now - session.lastUsedAt >= Math.min(TOUCH_INTERVAL_MS, this.#idleMs / 4)) {
      await this.#update(path, (sessions, at) => {
        const current = sessions.get(key);
        if (current) sessions.set(key, { ...current, lastUsedAt: at });
      });
    }
    this.#saved.set(key, new Set(session.labels));
    return { status: "owner", labels: session.labels };
  }

  async close(sessionId: string, claims: McpSessionClaims | undefined): Promise<void> {
    const path = this.#path(claims);
    if (!path) return;
    this.#saved.delete(sha256(sessionId));
    await this.#update(path, (sessions) => {
      sessions.delete(sha256(sessionId));
    });
  }

  /**
   * Save new labels before any message leaves this gateway. The client can only act on
   * a tool result it has received, so its next request finds the labels on any gateway.
   */
  saveLabelsBeforeSending(
    transport: StreamableHTTPServerTransport,
    sessionId: () => string | undefined,
    claims: McpSessionClaims | undefined
  ): void {
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      const id = sessionId();
      try {
        if (id) await this.#saveLabels(id, claims);
      } catch (cause) {
        console.error("[clawql-mcp-http] could not save session labels:", cause);
        if (!("id" in message) || message.id === undefined || "method" in message) return;
        return send(
          {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32603, message: MCP_SESSION_LABELS_UNSAVED_MESSAGE },
          },
          options
        );
      }
      return send(message, options);
    };
  }

  async #saveLabels(sessionId: string, claims: McpSessionClaims | undefined): Promise<void> {
    const labelKey = tenantScopedSessionId(getMcpRequestContext());
    const path = this.#path(claims);
    if (!labelKey || !path) return;
    const labels = [...getSessionLabelsSync(labelKey)];
    const key = sha256(sessionId);
    const saved = this.#saved.get(key);
    if (labels.every((label) => saved?.has(label))) return;
    await this.#update(path, (sessions) => {
      const current = sessions.get(key);
      if (!current) return;
      sessions.set(key, { ...current, labels: [...new Set([...current.labels, ...labels])] });
    });
    this.#saved.set(key, new Set([...(saved ?? []), ...labels]));
  }

  #expired(session: SharedSession, now: number): boolean {
    return now - session.lastUsedAt >= this.#idleMs;
  }

  #path(claims: McpSessionClaims | undefined): string | null {
    const org =
      claims?.orgId?.trim() ||
      claims?.tenantId?.trim() ||
      this.#env.CLAWQL_MANAGED_ORG_ID?.trim() ||
      "";
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(org) || org.includes("..")) return null;
    return join(resolveStateHome(this.#env), "orgs", org, "Dashboard", "mcp-sessions.json");
  }

  async #update(
    path: string,
    change: (sessions: Map<string, SharedSession>, now: number) => void
  ): Promise<void> {
    await updateJsonObject(
      path,
      (current) => {
        const now = Date.now();
        const sessions = new Map<string, SharedSession>();
        for (const [key, value] of Object.entries(current ?? {})) {
          const session = asSession(value);
          if (session && !this.#expired(session, now)) sessions.set(key, session);
        }
        change(sessions, now);
        const newest = [...sessions].sort(([, a], [, b]) => b.lastUsedAt - a.lastUsedAt);
        return Object.fromEntries(newest.slice(0, SHARED_MCP_SESSIONS_PER_ORG));
      },
      this.#env
    );
  }
}

/** Null when one gateway serves everyone (self-hosted, or no shared state database). */
export function createMcpSharedSessions(
  idleMs: number,
  env: NodeJS.ProcessEnv = process.env
): McpSharedSessions | null {
  if (!isHostedGatewayMode(env) || !stateDatabaseUrl(env)) return null;
  return new McpSharedSessions(idleMs, env);
}

/** Put the session's saved labels back in this gateway's memory before a tool runs. */
export function restoreSessionLabels(
  context: Parameters<typeof tenantScopedSessionId>[0],
  labels: readonly string[]
): void {
  const key = tenantScopedSessionId(context);
  if (key && labels.length > 0) accumulateSessionLabelsSync(key, labels);
}
