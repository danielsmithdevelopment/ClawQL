/**
 * Copy org-allowlisted local files from the shared base into a session leaf.
 *
 * The list lives on the org repository registry. It is never read from a file
 * inside the checkout. Copying is byte copy only — files are never executed.
 */
import { copyFile, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { Effect } from "effect";

import { isPathContained } from "@/lib/managed/live/agent-chat-workspace-invariant";

export const INCLUDE_PATH_LIMIT = 32;
export const INCLUDE_PATH_MAX_LEN = 240;

const PATH_ESCAPE = "Include path must stay inside the base and the session workspace.";

export function normalizeIncludePath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/");
  if (!cleaned) {
    throw new Error("Include path is empty.");
  }
  if (cleaned.length > INCLUDE_PATH_MAX_LEN) {
    throw new Error("Include path is too long.");
  }
  if (cleaned.includes("\0")) {
    throw new Error(PATH_ESCAPE);
  }
  if (cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(PATH_ESCAPE);
  }
  const parts = cleaned.split("/").filter((part) => part !== "." && part !== "");
  if (parts.length === 0 || parts.some((part) => part === "..")) {
    throw new Error(PATH_ESCAPE);
  }
  return parts.join("/");
}

export function normalizeIncludePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    try {
      const next = normalizeIncludePath(item);
      if (!seen.has(next)) {
        seen.add(next);
        out.push(next);
      }
    } catch {
      // Drop stored paths that would escape; copy and admin write still reject them.
    }
  }
  return out.slice(0, INCLUDE_PATH_LIMIT);
}

export function parseIncludePathsInput(raw: unknown): string[] {
  if (raw == null) return [];
  if (typeof raw === "string") {
    return parseIncludePathsInput(
      raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    );
  }
  if (!Array.isArray(raw)) {
    throw new Error("includePaths must be a list of relative file paths.");
  }
  if (raw.length > INCLUDE_PATH_LIMIT) {
    throw new Error(`At most ${INCLUDE_PATH_LIMIT} include paths.`);
  }
  const out = new Set<string>();
  const refused: string[] = [];
  let reason = "";
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("Include path must be a string.");
    }
    if (!item.trim()) continue;
    try {
      out.add(normalizeIncludePath(item));
    } catch (error) {
      refused.push(item.trim().slice(0, 80));
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  if (refused.length > 0) {
    const paths =
      refused.length === 1 ? "1 path was refused" : `${refused.length} paths were refused`;
    throw new Error(`${paths} and nothing was saved: ${refused.join(", ")}. ${reason}`);
  }
  return [...out];
}

async function pathMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch {
    return true;
  }
}

export type AgentChatIncludeSkipReason = "missing" | "not_a_file" | "already_present";

export type AgentChatIncludeCopyResult = {
  readonly copied: readonly string[];
  readonly skipped: readonly {
    readonly path: string;
    readonly reason: AgentChatIncludeSkipReason;
  }[];
};

export function includeSkipNote(skipped: AgentChatIncludeCopyResult["skipped"]): string | null {
  const reportable = skipped.filter((row) => row.reason !== "already_present");
  if (reportable.length === 0) return null;
  return reportable
    .map((row) =>
      row.reason === "missing"
        ? `${row.path} is not on the org base`
        : `${row.path} is not a file on the org base`
    )
    .join("; ");
}

/**
 * Copy each allowlisted relative path from `baseDir` into `workspace`.
 * Missing sources and non-files are skipped and returned. Path escape fails
 * closed. Files are not executed. An existing destination is left alone.
 */
export async function copyAgentChatIncludePaths(input: {
  readonly baseDir: string;
  readonly workspace: string;
  readonly includePaths: readonly string[];
}): Promise<AgentChatIncludeCopyResult> {
  if (input.includePaths.length === 0) return { copied: [], skipped: [] };
  const baseReal = await realpath(input.baseDir);
  const workspaceReal = await realpath(input.workspace);
  const copied: string[] = [];
  const skipped: { path: string; reason: AgentChatIncludeSkipReason }[] = [];

  for (const raw of input.includePaths) {
    const rel = normalizeIncludePath(raw);
    const srcJoined = resolve(baseReal, rel);
    const dstJoined = resolve(workspaceReal, rel);
    if (!isPathContained(baseReal, srcJoined) || srcJoined === baseReal) {
      throw new Error(PATH_ESCAPE);
    }
    if (!isPathContained(workspaceReal, dstJoined) || dstJoined === workspaceReal) {
      throw new Error(PATH_ESCAPE);
    }

    if (await pathMissing(srcJoined)) {
      skipped.push({ path: rel, reason: "missing" });
      continue;
    }

    const srcReal = await realpath(srcJoined);
    if (!isPathContained(baseReal, srcReal)) {
      throw new Error(PATH_ESCAPE);
    }
    const srcStat = await stat(srcReal);
    if (!srcStat.isFile()) {
      skipped.push({ path: rel, reason: "not_a_file" });
      continue;
    }

    await mkdir(dirname(dstJoined), { recursive: true });
    const dstParentReal = await realpath(dirname(dstJoined));
    if (!isPathContained(workspaceReal, dstParentReal)) {
      throw new Error(PATH_ESCAPE);
    }

    if (!(await pathMissing(dstJoined))) {
      skipped.push({ path: rel, reason: "already_present" });
      continue;
    }

    await copyFile(srcReal, dstJoined);
    copied.push(rel);
  }
  return { copied, skipped };
}

export const copyAgentChatIncludePathsEffect = (input: {
  readonly baseDir: string;
  readonly workspace: string;
  readonly includePaths: readonly string[];
}): Effect.Effect<AgentChatIncludeCopyResult, Error> =>
  Effect.tryPromise({
    try: () => copyAgentChatIncludePaths(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
