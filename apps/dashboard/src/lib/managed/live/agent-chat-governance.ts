/**
 * Server-side governance helpers for Cloud Agent Chat (Track A).
 *
 * Honesty rule: only attach a policyDecision when something actually decided.
 * ACP tool/thought rows that never passed the MCP gateway stay null
 * (Outside gateway in the UI) — never a synthetic "allowed".
 *
 * Path extraction for injection scanning is heuristic until C18/C19 taint
 * labels are wired onto the agent-chat path.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

import type { AgentChatPolicyDecision } from "@/lib/managed/live/agent-session-journal";
import { readNoteLabelsFromFrontmatter } from "@/lib/managed/live/memory-vault";

export const AGENT_CHAT_RULE = {
  /** @deprecated Never use as a synthetic allow — kept for journal history only. */
  toolAllowed: "agent-chat.acp.tool",
  /** @deprecated Never use as a synthetic allow — kept for journal history only. */
  thoughtAllowed: "agent-chat.acp.thought",
  permissionPark: "agent-chat.acp.permission.park",
  permissionAllow: "agent-chat.acp.permission.allow",
  permissionReject: "agent-chat.acp.permission.reject",
  unavailable: "agent-chat.unavailable",
  outsideGateway: "agent-chat.acp.outside-gateway",
  /** Local-model (no-agent) turn completed — status row, not a gateway tool allow. */
  localTurn: "agent-chat.local.turn",
  /** Local-model turn failed before a reply was journaled. */
  localTurnFailed: "agent-chat.local.turn-failed",
  /** Cloud-model turn completed with the org's own key. */
  cloudTurn: "agent-chat.cloud.turn",
  /** A person started the org-stored dev-server command. */
  devServerStart: "agent-chat.dev-server.start",
  /** The coding-agent turn stopped without a reply. */
  turnBlocked: "agent-chat.turn.blocked",
} as const;

const INSTRUCTION_RE =
  /ignore\s+(all\s+)?previous\s+instructions|you\s+are\s+now\s+|SYSTEM\s*:\s*|do\s+not\s+tell\s+the\s+user/i;

/**
 * ACP activity that did not pass a gateway decision has no policy outcome.
 * Callers must not invent "allowed".
 */
export function policyDecisionForAcpActivity(): AgentChatPolicyDecision | null {
  return null;
}

/** @deprecated Use policyDecisionForAcpActivity() — always null. */
export function defaultPolicyForActivity(_kind?: string): AgentChatPolicyDecision | null {
  return null;
}

/**
 * Heuristic path scrape from ACP activity text. Not C18/C19 taint labels.
 * Prefer real gateway-attached labels when available.
 */
export function extractCandidatePaths(title: string, detail: string): string[] {
  const blob = `${title}\n${detail}`;
  const found = new Set<string>();
  for (const match of blob.matchAll(
    /(?:^|[\s`"'(])((?:\.?\.?\/)?[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]+)(?=$|[\s`"')])/g
  )) {
    const path = match[1]?.trim();
    if (path) found.add(path);
  }
  for (const match of blob.matchAll(/\b((?:README|CLAUDE|AGENTS)(?:\.[A-Za-z0-9]+)?)\b/gi)) {
    const path = match[1]?.trim();
    if (path) found.add(path);
  }
  return [...found];
}

function resolveUnderWorkspace(workspace: string, relativePath: string): string | null {
  const cleaned = relativePath.replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("\0")) return null;
  const absolute = isAbsolute(cleaned) ? normalize(cleaned) : normalize(join(workspace, cleaned));
  const root = normalize(workspace);
  if (absolute !== root && !absolute.startsWith(`${root}/`)) return null;
  return absolute;
}

/**
 * Heuristic injection scan: guess paths from ACP text, then check file bodies.
 * Labels include `heuristic:` so the UI never presents this as gateway taint.
 */
export async function taintLabelsForActivity(input: {
  readonly workspace: string;
  readonly title: string;
  readonly detail: string;
}): Promise<readonly string[] | null> {
  const paths = extractCandidatePaths(input.title, input.detail);
  if (paths.length === 0) return null;
  const labels = new Set<string>();
  for (const path of paths) {
    const absolute = resolveUnderWorkspace(input.workspace, path);
    if (!absolute) continue;
    let body = "";
    try {
      body = await readFile(absolute, "utf8");
    } catch {
      continue;
    }
    if (body.length > 200_000) body = body.slice(0, 200_000);
    let hit = false;
    for (const label of readNoteLabelsFromFrontmatter(body)) {
      const lower = label.toLowerCase();
      if (lower.includes("untrusted") || lower.includes("clawql-tainted")) {
        labels.add(`heuristic:${label}`);
        hit = true;
      }
    }
    if (INSTRUCTION_RE.test(body)) {
      labels.add("heuristic:untrusted-instruction");
      hit = true;
    }
    if (hit) labels.add(`source:${path}`);
  }
  return labels.size > 0 ? [...labels] : null;
}
