/**
 * L4 slice 1 — inject the org ClawQL MCP endpoint into ACP `session/new`.
 *
 * When attached, ClawQL tools the coding agent calls hit NativeToolGate /
 * Panguard on the gateway (real enforcement). Agent-native Edit/Bash stay
 * Outside gateway. Gate denies serialize as JSON in MCP error content; we
 * parse those into journal `policyDecision` rows — never invent Allowed.
 */
import { Effect } from "effect";

import type { AcpMcpServerRef } from "clawql-agents";
import { managedGatewayBaseUrl } from "@/lib/managed/prod-shaped-route";
import type { AgentChatPolicyDecision } from "@/lib/managed/live/agent-session-journal";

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
};

export type NativeToolGateBlockShape = {
  readonly ok: false;
  readonly status: "blocked" | "mandate_required";
  readonly reason: string;
  readonly toolName: string;
  readonly mechanism: string;
};

function mcpToken(env: NodeJS.ProcessEnv): string {
  return (
    env.CLAWQL_AGENT_CHAT_MCP_TOKEN?.trim() ||
    env.CLAWQL_MCP_TOKEN?.trim() ||
    env.CLAWQL_GATEWAY_TOKEN?.trim() ||
    ""
  );
}

/**
 * Resolve mcpServers for ACP session/new. Skips (honestly) when the managed
 * gateway URL or a bearer token is missing — no silent empty attach.
 */
export const resolveAgentChatMcpInjectionEffect = (input: {
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatMcpInjection> =>
  Effect.sync(() => {
    const env = input.env ?? process.env;
    const base = managedGatewayBaseUrl(env);
    if (!base) {
      return {
        servers: [],
        attached: false,
        note: "ClawQL MCP not attached — set CLAWQL_MANAGED_GATEWAY_URL (NativeToolGate stays off for this turn).",
      };
    }
    const token = mcpToken(env);
    if (!token) {
      return {
        servers: [],
        attached: false,
        note: "ClawQL MCP not attached — set CLAWQL_AGENT_CHAT_MCP_TOKEN (or CLAWQL_MCP_TOKEN) for the org gateway.",
      };
    }
    const url = `${base}/mcp`;
    const server: AcpMcpServerRef = {
      name: "clawql",
      url,
      transport: "streamable-http",
      headers: { Authorization: `Bearer ${token}` },
    };
    return {
      servers: [server],
      attached: true,
      note: "ClawQL MCP attached — NativeToolGate applies to ClawQL tools. Agent-native Edit/Bash stay Outside gateway.",
    };
  });

/** Strip secrets from injection notes/servers before journaling. */
export function publicMcpInjectionNote(injection: AgentChatMcpInjection): string {
  return injection.note;
}

/**
 * Parse a NativeToolGate deny payload from MCP/ACP tool detail text.
 * Gate denies ship as `JSON.stringify(block)` inside MCP error content.
 */
export function parseNativeToolGateBlockFromText(
  detail: string
): NativeToolGateBlockShape | null {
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
      if (parsed.status !== "blocked" && parsed.status !== "mandate_required") continue;
      if (typeof parsed.toolName !== "string" || !parsed.toolName.trim()) continue;
      if (typeof parsed.mechanism !== "string" || !parsed.mechanism.trim()) continue;
      if (typeof parsed.reason !== "string") continue;
      return {
        ok: false,
        status: parsed.status,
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
  const ruleId =
    GATE_MECHANISM_RULE[block.mechanism] ?? `native-tool-gate.${block.mechanism}`;
  return {
    outcome: block.status === "mandate_required" ? "parked" : "blocked",
    ruleId,
  };
}

/**
 * ACP tool/thought policy for this turn.
 * - Gate deny in the tool detail → real blocked/parked decision
 * - Otherwise null (Outside gateway), even when MCP is attached — success
 *   through the gate is not yet correlated back to the ACP row
 */
export function policyDecisionForAcpToolActivity(input: {
  readonly mcpAttached: boolean;
  readonly detail: string;
}): AgentChatPolicyDecision | null {
  if (!input.mcpAttached) return null;
  const block = parseNativeToolGateBlockFromText(input.detail);
  if (!block) return null;
  return policyDecisionFromGateBlock(block);
}
