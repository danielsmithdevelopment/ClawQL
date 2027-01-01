/**
 * L4 slice 1 — inject the org ClawQL MCP endpoint into ACP `session/new`.
 *
 * When attached, ClawQL tools the coding agent calls hit NativeToolGate /
 * Panguard on the gateway (real enforcement). Agent-native Edit/Bash stay
 * Outside gateway. Gate denies serialize as JSON in MCP error content; we
 * parse those into journal `policyDecision` rows — never invent Allowed.
 *
 * Auth: mint a short-lived Bearer bound to orgId + sessionId (same signing
 * material as MCP OAuth). Never hand a deployment-wide static gateway token
 * to the agent unless an explicit labs escape hatch is set.
 */
import { Effect } from "effect";

import type { AcpMcpServerRef } from "clawql-agents";
import { agentChatTurnTokenSigningConfigured, mintAgentChatTurnTokenEffect } from "clawql-auth";
import { managedGatewayBaseUrl } from "@/lib/managed/prod-shaped-route";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import type { AgentChatPolicyDecision } from "@/lib/managed/live/agent-session-journal";
import { OPENCLAW_MCP_SKIP_NOTE } from "@/lib/managed/agent-chat-openclaw-mcp";

export type AgentChatMcpInjection = {
  readonly servers: readonly AcpMcpServerRef[];
  readonly attached: boolean;
  /** Human-readable honesty for the work log (no secrets). */
  readonly note: string;
};

const GATE_MECHANISM_RULE: Record<string, string> = {
  untrusted_read_taint: "native-tool-gate.untrusted_read_taint",
  data_flow: "native-tool-gate.data_flow",
  park_destructive_write: "native-tool-gate.park_destructive_write",
  park_write: "native-tool-gate.park_write",
  resume_consume_failed: "native-tool-gate.resume_consume_failed",
  resume_operation_mismatch: "native-tool-gate.resume_operation_mismatch",
  policy_path: "native-tool-gate.policy_path",
  declined_by_person: "native-tool-gate.declined_by_person",
  blocked_by_person: "native-tool-gate.blocked_by_person",
};

const GATE_BLOCK_STATUSES = ["blocked", "declined", "mandate_required"] as const;

export type NativeToolGateBlockShape = {
  readonly ok: false;
  readonly status: (typeof GATE_BLOCK_STATUSES)[number];
  readonly reason: string;
  readonly toolName: string;
  readonly mechanism: string;
};

/**
 * Labs/static deployment bearer — same double gate as `isE2eApprovalProof`:
 * never honor the escape hatch in production; require an explicit flag in non-prod.
 */
function staticMcpTokenAllowed(env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_ENV === "production") return false;
  const v = env.CLAWQL_AGENT_CHAT_MCP_TOKEN_ALLOW_STATIC?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function staticMcpToken(env: NodeJS.ProcessEnv): string {
  if (!staticMcpTokenAllowed(env)) return "";
  return (
    env.CLAWQL_AGENT_CHAT_MCP_TOKEN?.trim() ||
    env.CLAWQL_MCP_TOKEN?.trim() ||
    env.CLAWQL_GATEWAY_TOKEN?.trim() ||
    ""
  );
}

/**
 * Resolve mcpServers for ACP session/new. Skips (honestly) when the managed
 * gateway URL or turn-token signing material is missing — no silent empty attach.
 */
export const resolveAgentChatMcpInjectionEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorSub?: string | null;
  /** T43: thread owner for private notes. */
  readonly ownerUserId?: string | null;
  readonly codingAgent?: string | null;
  readonly localModel?: boolean;
  /** T15: untrusted IFC labels from quoted memory notes for gateway taint. */
  readonly sessionIfcLabels?: readonly string[] | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatMcpInjection> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const hosted = isHostedExecutionBlocked(env);
    const publicGateway = env.CLAWQL_PUBLIC_GATEWAY_URL?.trim().replace(/\/$/, "") ?? "";
    const base = hosted ? publicGateway || undefined : managedGatewayBaseUrl(env);
    if (!base) {
      return {
        servers: [],
        attached: false,
        note: hosted
          ? "Ontologiql tools were not attached because the public gateway address is missing."
          : "Ontologiql MCP not attached — set CLAWQL_MANAGED_GATEWAY_URL (NativeToolGate stays off for this turn).",
      };
    }
    const url = `${base}/mcp`;
    const orgId = input.orgId.trim();
    const sessionId = input.sessionId.trim();
    if (!orgId || !sessionId) {
      return {
        servers: [],
        attached: false,
        note: "Ontologiql MCP not attached — orgId and sessionId are required to mint a turn token.",
      };
    }

    if (agentChatTurnTokenSigningConfigured(env)) {
      const { aiProviderForConsoleAgent } = yield* Effect.promise(() => import("clawql-agents"));
      const minted = yield* mintAgentChatTurnTokenEffect({
        orgId,
        sessionId,
        actorSub: input.actorSub,
        ownerUserId: input.ownerUserId,
        sessionIfcLabels: input.sessionIfcLabels,
        aiProvider: aiProviderForConsoleAgent({
          agentId: input.codingAgent,
          localModel: input.localModel === true,
        }),
        env,
      }).pipe(
        Effect.map((row) => ({ ok: true as const, row })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            reason:
              err && typeof err === "object" && "reason" in err
                ? String((err as { reason?: unknown }).reason ?? "mint_failed")
                : "mint_failed",
          })
        )
      );
      if (minted.ok) {
        const server: AcpMcpServerRef = {
          name: "clawql",
          url,
          transport: "streamable-http",
          headers: { Authorization: `Bearer ${minted.row.accessToken}` },
        };
        return {
          servers: [server],
          attached: true,
          note: `Ontologiql MCP attached with per-turn token (org+session bound, ${minted.row.expiresIn}s TTL). NativeToolGate applies to Ontologiql tools, including Agent Chat environment tools that list, start, prompt, and wait on child threads. Agent-native Edit/Bash stay Outside gateway.`,
        };
      }
      return {
        servers: [],
        attached: false,
        note: `Ontologiql MCP not attached — turn token mint failed (${minted.reason}). Set CLAWQL_MCP_OAUTH_SIGNING_SECRET (shared with the gateway).`,
      };
    }

    const staticToken = staticMcpToken(env);
    if (staticToken) {
      const server: AcpMcpServerRef = {
        name: "clawql",
        url,
        transport: "streamable-http",
        headers: { Authorization: `Bearer ${staticToken}` },
      };
      return {
        servers: [server],
        attached: true,
        note: "Ontologiql MCP attached via CLAWQL_AGENT_CHAT_MCP_TOKEN_ALLOW_STATIC (non-production labs only — not org/session bound). Prefer CLAWQL_MCP_OAUTH_SIGNING_SECRET for per-turn mint.",
      };
    }

    return {
      servers: [],
      attached: false,
      note: "Ontologiql MCP not attached — set CLAWQL_MCP_OAUTH_SIGNING_SECRET (shared with the gateway) to mint a per-turn org+session token.",
    };
  });

/** Strip secrets from injection notes/servers before journaling. */
export function publicMcpInjectionNote(injection: AgentChatMcpInjection): string {
  return injection.note;
}

/**
 * OpenClaw `openclaw acp` is a Gateway bridge. It rejects per-session
 * `mcpServers`, so the console must not attach ClawQL or project servers
 * and must not journal an attach that did not happen.
 */
export function mcpInjectionForCodingAgent(
  providerId: string,
  injection: AgentChatMcpInjection
): AgentChatMcpInjection {
  if (providerId !== "openclaw") return injection;
  return {
    servers: [],
    attached: false,
    note: OPENCLAW_MCP_SKIP_NOTE,
  };
}

/**
 * Parse a NativeToolGate deny payload from MCP/ACP tool detail text.
 * Gate denies ship as `JSON.stringify(block)` inside MCP error content.
 */
export function parseNativeToolGateBlockFromText(detail: string): NativeToolGateBlockShape | null {
  const trimmed = detail.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  // ACP may wrap the JSON in prose or markdown fences.
  for (const match of trimmed.matchAll(/\{[\s\S]*?"mechanism"\s*:\s*"[^"]+"[\s\S]*?\}/g)) {
    if (match[0]) candidates.push(match[0]);
  }
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.ok !== false) continue;
      const status = GATE_BLOCK_STATUSES.find((known) => known === parsed.status);
      if (!status) continue;
      if (typeof parsed.toolName !== "string" || !parsed.toolName.trim()) continue;
      if (typeof parsed.mechanism !== "string" || !parsed.mechanism.trim()) continue;
      if (typeof parsed.reason !== "string") continue;
      return {
        ok: false,
        status,
        reason: parsed.reason,
        toolName: parsed.toolName.trim(),
        mechanism: parsed.mechanism.trim(),
      };
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Map a real gate block to a journal policyDecision — never invents allowed. */
export function policyDecisionFromGateBlock(
  block: NativeToolGateBlockShape
): AgentChatPolicyDecision {
  const ruleId = GATE_MECHANISM_RULE[block.mechanism] ?? `native-tool-gate.${block.mechanism}`;
  return {
    outcome: block.status === "mandate_required" ? "parked" : "blocked",
    ruleId,
  };
}

export type NativeToolSuccessShape = {
  readonly ok: true;
  readonly toolName: string;
};

/** Parse a ClawQL MCP success payload that names the tool the gate allowed. */
export function parseNativeToolSuccessFromText(detail: string): NativeToolSuccessShape | null {
  const trimmed = detail.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  for (const match of trimmed.matchAll(/\{[\s\S]*?"ok"\s*:\s*true[\s\S]*?\}/g)) {
    if (match[0]) candidates.push(match[0]);
  }
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.ok !== true) continue;
      if (typeof parsed.toolName !== "string" || !parsed.toolName.trim()) continue;
      return { ok: true, toolName: parsed.toolName.trim() };
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Gateway IFC labels carried on a ClawQL tool result — not path-scrape heuristics. */
export function gatewayTaintLabelsFromText(detail: string): readonly string[] | null {
  const trimmed = detail.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  for (const match of trimmed.matchAll(/\{[\s\S]*\}/g)) {
    if (match[0]) candidates.push(match[0]);
  }
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const labels = new Set<string>();
      if (Array.isArray(parsed.sessionIfcLabels)) {
        for (const label of parsed.sessionIfcLabels) {
          if (typeof label === "string" && label.trim()) labels.add(label.trim());
        }
      }
      if (Array.isArray(parsed.ifcLabels)) {
        for (const label of parsed.ifcLabels) {
          if (typeof label === "string" && label.trim()) labels.add(label.trim());
        }
      }
      if (labels.size > 0) return [...labels];
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * The console skips its own tool entry only when it has the gateway's record for that same call.
 * A title is not that record: a native read of `packages/clawql-api/...` contains the word and the
 * gateway never saw the call. The coding-agent update does not carry the gateway's record id, so
 * the console keeps its entry.
 */
export function gatewayRecordIdForCall(_update: {
  readonly title?: unknown;
  readonly toolCallId?: unknown;
}): string | null {
  return null;
}

export function skipConsoleToolCallEntry(gatewayRecordId: string | null | undefined): boolean {
  return Boolean(gatewayRecordId?.trim());
}

/**
 * ACP tool/thought policy for this turn.
 * - Gate deny in the tool detail → real blocked/parked decision
 * - A success payload, even one that names toolName, is not a gateway decision
 *   record. Those rows stay Outside gateway until allow/WORM ids are correlated.
 * - Otherwise null (Outside gateway)
 */
export function policyDecisionForAcpToolActivity(input: {
  readonly mcpAttached: boolean;
  readonly detail: string;
}): AgentChatPolicyDecision | null {
  if (!input.mcpAttached) return null;
  const block = parseNativeToolGateBlockFromText(input.detail);
  if (block) return policyDecisionFromGateBlock(block);
  return null;
}
