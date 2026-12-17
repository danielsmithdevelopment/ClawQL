/**
 * Session workspace snapshots for Cloud Agent Chat.
 * Compares files before and after a turn. Does not read credential files.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

import type { AgentChatChange } from "@/lib/managed/live/agent-session-journal";

const MAX_FILES = 200;
const MAX_BYTES = 64_000;
const SKIP = new Set([".git", "node_modules"]);

export type WorkspaceSnapshot = ReadonlyMap<
  string,
  { readonly hash: string; readonly text: string }
>;

async function walk(root: string, dir: string, out: string[]): Promise<void> {
  if (out.length >= MAX_FILES) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(root, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    out.push(relative(root, full));
  }
}

export async function snapshotWorkspace(root: string): Promise<WorkspaceSnapshot> {
  const paths: string[] = [];
  await walk(root, root, paths);
  const snap = new Map<string, { hash: string; text: string }>();
  for (const path of paths) {
    const full = join(root, path);
    try {
      const info = await stat(full);
      if (!info.isFile() || info.size > MAX_BYTES) continue;
      const text = await readFile(full, "utf8");
      snap.set(path, {
        hash: createHash("sha256").update(text).digest("hex"),
        text,
      });
    } catch {
      // Unreadable files stay out of the review diff.
    }
  }
  return snap;
}

function lineDiff(before: string, after: string): string {
  const left = before.split("\n");
  const right = after.split("\n");
  const lines = [`--- before`, `+++ after`];
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max && lines.length < 80; i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === b) continue;
    if (a !== undefined) lines.push(`-${a}`);
    if (b !== undefined) lines.push(`+${b}`);
  }
  return lines.join("\n").slice(0, 6_000);
}

export function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot
): AgentChatChange[] {
  const changes: AgentChatChange[] = [];
  const paths = new Set([...before.keys(), ...after.keys()]);
  for (const path of [...paths].sort()) {
    const prev = before.get(path);
    const next = after.get(path);
    if (prev && next && prev.hash === next.hash) continue;
    if (!prev && next) {
      changes.push({ path, status: "added", diff: lineDiff("", next.text) });
    } else if (prev && !next) {
      changes.push({ path, status: "removed", diff: lineDiff(prev.text, "") });
    } else if (prev && next) {
      changes.push({ path, status: "changed", diff: lineDiff(prev.text, next.text) });
    }
    if (changes.length >= 40) break;
  }
  return changes;
}
