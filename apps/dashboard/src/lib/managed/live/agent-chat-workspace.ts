/**
 * Session workspace snapshots for Cloud Agent Chat.
 * Compares files before and after a turn. Does not read credential files.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import type {
  AgentChatChange,
  AgentChatChangeAuthor,
} from "@/lib/managed/live/agent-session-journal";

/** Soft cap on snapshot walks — callers must treat truncation as incomplete. */
export const WORKSPACE_SNAPSHOT_MAX_FILES = 200;
/** Soft cap on per-turn change lists — revert must treat truncation as incomplete. */
export const WORKSPACE_DIFF_MAX_CHANGES = 40;
const MAX_BYTES = 64_000;
const SKIP = new Set([".git", "node_modules"]);

export type WorkspaceFileEntry = {
  readonly hash: string;
  readonly text: string;
  readonly kind: "text" | "binary" | "too_large";
};

export type WorkspaceSnapshot = ReadonlyMap<string, WorkspaceFileEntry>;

export type WorkspaceSnapshotCapture = {
  readonly files: WorkspaceSnapshot;
  readonly truncated: boolean;
  readonly maxFiles: number;
};

async function walk(
  root: string,
  dir: string,
  out: string[],
  maxFiles: number
): Promise<{ truncated: boolean }> {
  if (out.length >= maxFiles) return { truncated: true };
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { truncated: false };
  }
  for (const entry of entries) {
    if (out.length >= maxFiles) return { truncated: true };
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await walk(root, full, out, maxFiles);
      if (nested.truncated) return { truncated: true };
      continue;
    }
    if (!entry.isFile()) continue;
    out.push(relative(root, full));
  }
  return { truncated: false };
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8_000));
  return sample.includes(0);
}

/** Journal keys: no absolute paths, no `..` segments (Track D prep). */
export function isSafeWorkspaceRelativeKey(path: string): boolean {
  if (!path || path.includes("\0")) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (/^[a-zA-Z]:[\\/]/.test(path)) return false;
  return !path.split(/[/\\]/).includes("..");
}

/**
 * Reject absolute paths and anything that resolves outside root (Track D prep).
 * Symlinks are already skipped by the walk (Dirent lstat semantics).
 */
export function isSafeWorkspaceRelativePath(path: string, root: string): boolean {
  if (!isSafeWorkspaceRelativeKey(path)) return false;
  const rootResolved = resolve(root);
  const full = resolve(rootResolved, path);
  return full === rootResolved || full.startsWith(rootResolved + sep);
}

export async function captureWorkspaceSnapshot(
  root: string,
  options: { readonly maxFiles?: number } = {}
): Promise<WorkspaceSnapshotCapture> {
  const maxFiles = options.maxFiles ?? WORKSPACE_SNAPSHOT_MAX_FILES;
  const paths: string[] = [];
  const { truncated } = await walk(root, root, paths, maxFiles);
  const snap = new Map<string, WorkspaceFileEntry>();
  for (const path of paths) {
    if (!isSafeWorkspaceRelativePath(path, root)) continue;
    const full = join(root, path);
    try {
      const info = await stat(full);
      if (!info.isFile()) continue;
      if (info.size > MAX_BYTES) {
        const hash = createHash("sha256").update(`too_large:${info.size}`).digest("hex");
        snap.set(path, { hash, text: "", kind: "too_large" });
        continue;
      }
      const buf = await readFile(full);
      if (looksBinary(buf)) {
        snap.set(path, {
          hash: createHash("sha256").update(buf).digest("hex"),
          text: "",
          kind: "binary",
        });
        continue;
      }
      const text = buf.toString("utf8");
      snap.set(path, {
        hash: createHash("sha256").update(text).digest("hex"),
        text,
        kind: "text",
      });
    } catch {
      // Unreadable files stay out of the review diff.
    }
  }
  return { files: snap, truncated, maxFiles };
}

export async function snapshotWorkspace(root: string): Promise<WorkspaceSnapshot> {
  return (await captureWorkspaceSnapshot(root)).files;
}

export function lineDiff(before: string, after: string): string {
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

/** Drop whitespace-only +/- lines so operators can hide noise (Track C2). */
export function hideWhitespaceInDiff(diff: string): string {
  return diff
    .split("\n")
    .filter((line) => {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return line.slice(1).trim().length > 0;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return line.slice(1).trim().length > 0;
      }
      return true;
    })
    .join("\n");
}

function placeholderDiff(kind: "binary" | "too_large", status: string): string {
  if (kind === "binary") {
    return `Binary file ${status} (contents omitted)`;
  }
  return `File too large to diff (limit ${MAX_BYTES} bytes)`;
}

function entryChange(
  path: string,
  status: AgentChatChange["status"],
  prev: WorkspaceFileEntry | undefined,
  next: WorkspaceFileEntry | undefined,
  authoredBy: AgentChatChangeAuthor | null
): AgentChatChange {
  const kind = next?.kind ?? prev?.kind ?? "text";
  if (kind === "binary" || kind === "too_large") {
    return {
      path,
      status,
      diff: placeholderDiff(kind, status),
      kind,
      renamedFrom: null,
      authoredBy,
    };
  }
  return {
    path,
    status,
    diff: lineDiff(prev?.text ?? "", next?.text ?? ""),
    kind: "text",
    renamedFrom: null,
    authoredBy,
  };
}

export type WorkspaceDiffResult = {
  readonly changes: AgentChatChange[];
  readonly truncated: boolean;
};

export function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  options: { readonly authoredBy?: AgentChatChangeAuthor | null } = {}
): WorkspaceDiffResult {
  const authoredBy = options.authoredBy ?? null;
  const changes: AgentChatChange[] = [];
  const paths = new Set([...before.keys(), ...after.keys()]);
  const removed: { path: string; entry: WorkspaceFileEntry }[] = [];
  const added: { path: string; entry: WorkspaceFileEntry }[] = [];

  for (const path of [...paths].sort()) {
    const prev = before.get(path);
    const next = after.get(path);
    if (prev && next && prev.hash === next.hash) continue;
    if (!prev && next) added.push({ path, entry: next });
    else if (prev && !next) removed.push({ path, entry: prev });
    else if (prev && next) {
      changes.push(entryChange(path, "changed", prev, next, authoredBy));
    }
  }

  // Rename heuristic: same content hash, one path removed and one added.
  const usedRemoved = new Set<string>();
  const usedAdded = new Set<string>();
  for (const rem of removed) {
    const match = added.find(
      (item) => !usedAdded.has(item.path) && item.entry.hash === rem.entry.hash
    );
    if (!match) continue;
    usedRemoved.add(rem.path);
    usedAdded.add(match.path);
    changes.push({
      path: match.path,
      status: "renamed",
      diff:
        rem.entry.kind === "text" && match.entry.kind === "text"
          ? lineDiff(rem.entry.text, match.entry.text)
          : placeholderDiff(
              rem.entry.kind === "too_large" || match.entry.kind === "too_large"
                ? "too_large"
                : "binary",
              "renamed"
            ),
      kind:
        rem.entry.kind === "text" && match.entry.kind === "text"
          ? "text"
          : rem.entry.kind === "too_large" || match.entry.kind === "too_large"
            ? "too_large"
            : "binary",
      renamedFrom: rem.path,
      authoredBy,
    });
  }

  for (const rem of removed) {
    if (usedRemoved.has(rem.path)) continue;
    changes.push(entryChange(rem.path, "removed", rem.entry, undefined, authoredBy));
  }
  for (const add of added) {
    if (usedAdded.has(add.path)) continue;
    changes.push(entryChange(add.path, "added", undefined, add.entry, authoredBy));
  }

  const truncated = changes.length > WORKSPACE_DIFF_MAX_CHANGES;
  return {
    changes: changes.slice(0, WORKSPACE_DIFF_MAX_CHANGES),
    truncated,
  };
}

export function serializeWorkspaceSnapshot(
  snap: WorkspaceSnapshot
): Record<string, WorkspaceFileEntry> {
  const out: Record<string, WorkspaceFileEntry> = {};
  for (const [path, entry] of snap) out[path] = entry;
  return out;
}

export function deserializeWorkspaceSnapshot(
  raw: unknown,
  options: { readonly root?: string } = {}
): { readonly files: WorkspaceSnapshot; readonly dropped: number } {
  const map = new Map<string, WorkspaceFileEntry>();
  let dropped = 0;
  if (!raw || typeof raw !== "object") return { files: map, dropped: 0 };
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    const kind =
      row.kind === "binary" || row.kind === "too_large" || row.kind === "text" ? row.kind : "text";
    const hash = typeof row.hash === "string" ? row.hash : "";
    const text = typeof row.text === "string" ? row.text : "";
    if (!path || !hash) continue;
    const safe = options.root
      ? isSafeWorkspaceRelativePath(path, options.root)
      : isSafeWorkspaceRelativeKey(path);
    if (!safe) {
      dropped += 1;
      continue;
    }
    map.set(path, { hash, text, kind });
  }
  return { files: map, dropped };
}

export type ApplyWorkspaceSnapshotResult = {
  readonly restored: number;
  readonly removed: number;
  readonly skipped: readonly string[];
  readonly droppedUnsafe: number;
};

/**
 * Restore text files from a before-snapshot.
 * Deletions are scoped to `removeOnly` (checkpoint-recorded additions / rename targets)
 * so a truncated live walk can never unlink untouched files outside the snapshot window.
 * Binary / too_large entries cannot be reconstructed — they are listed in skipped.
 */
export async function applyWorkspaceSnapshot(
  root: string,
  before: WorkspaceSnapshot,
  options: {
    readonly removeOnly?: ReadonlySet<string> | readonly string[];
  } = {}
): Promise<ApplyWorkspaceSnapshotResult> {
  const removeOnly = options.removeOnly
    ? options.removeOnly instanceof Set
      ? options.removeOnly
      : new Set(options.removeOnly)
    : null;
  const skipped: string[] = [];
  let restored = 0;
  let removed = 0;
  let droppedUnsafe = 0;

  for (const [path, entry] of before) {
    if (!isSafeWorkspaceRelativePath(path, root)) {
      droppedUnsafe += 1;
      continue;
    }
    if (entry.kind !== "text") {
      skipped.push(path);
      continue;
    }
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, entry.text, "utf8");
    restored += 1;
  }

  // Only delete paths we have positive evidence the turn created (added / rename target).
  // Never "live keys not in before" — that race against MAX_FILES truncates into data loss.
  if (removeOnly) {
    for (const path of removeOnly) {
      if (!isSafeWorkspaceRelativePath(path, root)) {
        droppedUnsafe += 1;
        continue;
      }
      if (before.has(path)) continue;
      const full = join(root, path);
      try {
        await unlink(full);
        removed += 1;
      } catch {
        // Already gone.
      }
    }
  }

  return { restored, removed, skipped, droppedUnsafe };
}
