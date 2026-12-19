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
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("Include path must be a string.");
    }
    if (!item.trim()) continue;
    const next = normalizeIncludePath(item);
    if (!seen.has(next)) {
      seen.add(next);
      out.push(next);
    }
  }
  return out;
}

async function pathMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch {
    return true;
  }
}

/**
 * Copy each allowlisted relative path from `baseDir` into `workspace`.
 * Missing sources are skipped. Path escape fails closed. Files are not executed.
 */
export async function copyAgentChatIncludePaths(input: {
  readonly baseDir: string;
  readonly workspace: string;
  readonly includePaths: readonly string[];
}): Promise<readonly string[]> {
  if (input.includePaths.length === 0) return [];
  const baseReal = await realpath(input.baseDir);
  const workspaceReal = await realpath(input.workspace);
  const copied: string[] = [];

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

    if (await pathMissing(srcJoined)) continue;

    const srcReal = await realpath(srcJoined);
    if (!isPathContained(baseReal, srcReal)) {
      throw new Error(PATH_ESCAPE);
    }
    const srcStat = await stat(srcReal);
    if (!srcStat.isFile()) continue;

    await mkdir(dirname(dstJoined), { recursive: true });
    const dstParentReal = await realpath(dirname(dstJoined));
    if (!isPathContained(workspaceReal, dstParentReal)) {
      throw new Error(PATH_ESCAPE);
    }

    if (!(await pathMissing(dstJoined))) continue;

    await copyFile(srcReal, dstJoined);
    copied.push(rel);
  }
  return copied;
}

export const copyAgentChatIncludePathsEffect = (input: {
  readonly baseDir: string;
  readonly workspace: string;
  readonly includePaths: readonly string[];
}): Effect.Effect<readonly string[], Error> =>
  Effect.tryPromise({
    try: () => copyAgentChatIncludePaths(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
