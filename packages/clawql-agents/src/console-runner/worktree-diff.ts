/**
 * File changes for a runner turn. Computed on the customer's computer.
 * The hosted server does not run git.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const RUNNER_DIFF_MAX_FILES = 200;
export const RUNNER_DIFF_MAX_FILE_BYTES = 200 * 1024;

export type RunnerWorktreeChange = {
  readonly path: string;
  readonly status: "added" | "removed" | "changed";
  readonly diff: string;
};

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 * 1024 * 1024 }
  );
}

function clipDiff(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= RUNNER_DIFF_MAX_FILE_BYTES) return text;
  return `${text.slice(0, RUNNER_DIFF_MAX_FILE_BYTES)}\n`;
}

function statusOf(code: string): RunnerWorktreeChange["status"] {
  if (code.startsWith("A") || code === "??") return "added";
  if (code.startsWith("D")) return "removed";
  return "changed";
}

export function diffSessionWorktree(workspaceRoot: string): {
  readonly changes: readonly RunnerWorktreeChange[];
  readonly truncated: boolean;
} {
  if (!existsSync(workspaceRoot)) return { changes: [], truncated: false };
  try {
    if (git(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]).trim() !== "true") {
      return { changes: [], truncated: false };
    }
  } catch {
    return { changes: [], truncated: false };
  }

  const rows: RunnerWorktreeChange[] = [];
  const seen = new Set<string>();
  const nameStatus = git(workspaceRoot, ["diff", "--name-status", "HEAD"]);
  for (const line of nameStatus.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tab = trimmed.indexOf("\t");
    if (tab < 0) continue;
    const code = trimmed.slice(0, tab).trim();
    const path = trimmed.slice(tab + 1).trim();
    if (!path || path.includes("..")) continue;
    seen.add(path);
    let diff = "";
    try {
      diff = git(workspaceRoot, ["diff", "HEAD", "--", path]);
    } catch {
      // Keep an empty diff when git cannot describe the path.
    }
    rows.push({ path, status: statusOf(code), diff: clipDiff(diff) });
    if (rows.length >= RUNNER_DIFF_MAX_FILES) return { changes: rows, truncated: true };
  }

  const untracked = git(workspaceRoot, ["ls-files", "--others", "--exclude-standard"]);
  for (const path of untracked.split("\n")) {
    const rel = path.trim();
    if (!rel || seen.has(rel) || rel.includes("..")) continue;
    const abs = join(workspaceRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    let body = "";
    try {
      const buf = readFileSync(abs);
      body =
        buf.byteLength > RUNNER_DIFF_MAX_FILE_BYTES
          ? buf.subarray(0, RUNNER_DIFF_MAX_FILE_BYTES).toString("utf8")
          : buf.toString("utf8");
    } catch {
      // Unreadable files still appear as added with an empty body.
    }
    rows.push({
      path: rel,
      status: "added",
      diff: clipDiff(`--- /dev/null\n+++ b/${rel}\n${body}`),
    });
    if (rows.length >= RUNNER_DIFF_MAX_FILES) return { changes: rows, truncated: true };
  }
  return { changes: rows, truncated: false };
}
