/**
 * Server-side governance helpers for Cloud Agent Chat (Track A).
 * Policy defaults and taint scanning for work-log rows.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

import type {
  AgentChatActivity,
  AgentChatPolicyDecision,
} from "@/lib/managed/live/agent-session-journal";
import { readNoteLabelsFromFrontmatter } from "@/lib/managed/live/memory-vault";

export const AGENT_CHAT_RULE = {
  toolAllowed: "agent-chat.acp.tool",
  thoughtAllowed: "agent-chat.acp.thought",
  permissionPark: "agent-chat.acp.permission.park",
  permissionAllow: "agent-chat.acp.permission.allow",
  permissionReject: "agent-chat.acp.permission.reject",
  unavailable: "agent-chat.unavailable",
} as const;

const INSTRUCTION_RE =
  /ignore\s+(all\s+)?previous\s+instructions|you\s+are\s+now\s+|SYSTEM\s*:\s*|do\s+not\s+tell\s+the\s+user/i;

export function defaultPolicyForActivity(
  kind: AgentChatActivity["kind"]
): AgentChatPolicyDecision {
  if (kind === "thought") {
    return { outcome: "allowed", ruleId: AGENT_CHAT_RULE.thoughtAllowed };
  }
  return { outcome: "allowed", ruleId: AGENT_CHAT_RULE.toolAllowed };
}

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
    for (const label of readNoteLabelsFromFrontmatter(body)) {
      const lower = label.toLowerCase();
      if (lower.includes("untrusted") || lower.includes("clawql-tainted")) {
        labels.add(label);
        labels.add(`source:${path}`);
      }
    }
    if (INSTRUCTION_RE.test(body)) {
      labels.add("untrusted-instruction");
      labels.add(`source:${path}`);
    }
  }
  return labels.size > 0 ? [...labels] : null;
}
