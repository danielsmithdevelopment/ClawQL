/**
 * OKF `log.md` — append-only changelog under the recall scan root.
 */

import { Effect } from "effect";
import { MemoryError } from "../effect/memory-errors.js";
import { memoryFromPromise } from "../effect/memory-effect-utils.js";
import { memoryRecallScanRoot, okfLogFileRel } from "../vault/recall-scan-root.js";
import { readVaultTextFile, withVaultWriteLock, writeVaultTextFileAtomic } from "../vault/utils.js";

const LOG_HEADER = [
  "---",
  'type: "log"',
  'title: "Memory vault log"',
  'description: "Append-only OKF changelog of memory_ingest events"',
  "tags: [clawql-ingest, okf-log]",
  'okf_version: "0.2"',
  "status: current",
  "clawql_generated: okf_log",
  "clawql_okf: true",
  "---",
  "",
  "# Memory vault log",
  "",
  "Append-only OKF `log.md`. Each successful `memory_ingest` adds a dated entry.",
  "",
].join("\n");

export type OkfLogEntry = {
  timestamp: string;
  title: string;
  path: string;
  type: string;
  correlationId?: string;
  skipped?: boolean;
};

/** Unlocked body — caller must hold the vault write lock (or accept races). */
async function appendOkfMemoryLogUnlocked(vaultRoot: string, entry: OkfLogEntry): Promise<void> {
  if (process.env.CLAWQL_MEMORY_OKF_LOG?.trim() === "0") return;
  try {
    const { readVaultTextFile } = await import("../vault/utils.js");
    const { noteAccessFromMarkdown } = await import("../visibility/can-read-note.js");
    const note = await readVaultTextFile(vaultRoot, entry.path);
    const access = noteAccessFromMarkdown(note);
    if (access.visibility !== "org") return;
  } catch {
    // If the note cannot be read, do not name it in the shared log.
    return;
  }

  const rel = okfLogFileRel(memoryRecallScanRoot());
  let existing: string;
  try {
    existing = await readVaultTextFile(vaultRoot, rel);
  } catch {
    existing = LOG_HEADER;
  }

  if (!existing.trim()) existing = LOG_HEADER;

  const date = entry.timestamp.slice(0, 10);
  const corr = entry.correlationId?.trim()
    ? ` · correlation \`${entry.correlationId.trim().replace(/`/g, "'")}\``
    : "";
  const skip = entry.skipped ? " _(duplicate skipped)_" : "";
  const line = `- **${entry.timestamp}** — [[${entry.title.replace(/\]\]/g, "")}]] (\`${entry.path}\`) type=\`${entry.type}\`${corr}${skip}`;

  const heading = `## ${date}`;
  let next: string;
  if (existing.includes(`\n${heading}\n`) || existing.startsWith(`${heading}\n`)) {
    const idx = existing.indexOf(heading);
    const afterHeading = idx + heading.length;
    const rest = existing.slice(afterHeading);
    const nextHeading = rest.search(/\n## /);
    const before = existing.slice(0, afterHeading);
    const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
    const after = nextHeading === -1 ? "" : rest.slice(nextHeading);
    const sectionTrim = section.endsWith("\n") ? section : `${section}\n`;
    next = `${before}${sectionTrim}${line}\n${after}`.replace(/\n{3,}/g, "\n\n");
  } else {
    next = `${existing.trimEnd()}\n\n${heading}\n\n${line}\n`;
  }

  await writeVaultTextFileAtomic(vaultRoot, rel, next);
}

/**
 * Append one ingest event to `Memory/log.md` (or scan-root equivalent).
 * Disabled when **`CLAWQL_MEMORY_OKF_LOG=0`** (new writes only).
 * Takes the vault write lock (DD3) — do not call while already holding it.
 */
export function appendOkfMemoryLogEffect(
  vaultRoot: string,
  entry: OkfLogEntry
): Effect.Effect<void, MemoryError> {
  return memoryFromPromise(() =>
    withVaultWriteLock(vaultRoot, () => appendOkfMemoryLogUnlocked(vaultRoot, entry))
  );
}

/**
 * Remove or redact OKF log lines that name a vault-relative note path (C6).
 * Always runs when the file exists — `CLAWQL_MEMORY_OKF_LOG=0` only gates new appends (DD4).
 * Caller must already hold the vault write lock (erase path).
 */
export function redactOkfMemoryLogForPathEffect(
  vaultRoot: string,
  notePath: string,
  pathId?: string
): Effect.Effect<{ changed: boolean; missing: boolean }, MemoryError> {
  return memoryFromPromise(async () => {
    const rel = okfLogFileRel(memoryRecallScanRoot());
    let existing: string;
    try {
      existing = await readVaultTextFile(vaultRoot, rel);
    } catch {
      return { changed: false, missing: true };
    }
    if (!existing.trim()) return { changed: false, missing: false };

    const norm = notePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    const pathNeedle = `\`${norm}\``;
    const marker = pathId?.trim()
      ? `- _(erased)_ pathId=\`${pathId.trim().replace(/`/g, "'")}\``
      : `- _(erased)_`;

    const lines = existing.split(/\r?\n/);
    let changed = false;
    const nextLines = lines.map((line) => {
      if (!line.includes(pathNeedle) && !line.includes(`(${norm})`)) return line;
      if (!/^\s*-\s+/.test(line)) return line;
      changed = true;
      return marker;
    });
    if (!changed) return { changed: false, missing: false };

    const next = nextLines.join("\n");
    if (next === existing) return { changed: false, missing: false };
    await writeVaultTextFileAtomic(vaultRoot, rel, next);
    return { changed: true, missing: false };
  });
}

/** Promise façade — acquires vault write lock. */
export async function appendOkfMemoryLog(vaultRoot: string, entry: OkfLogEntry): Promise<void> {
  return Effect.runPromise(appendOkfMemoryLogEffect(vaultRoot, entry));
}

/** Promise façade for erase scrub (caller holds lock). */
export async function redactOkfMemoryLogForPath(
  vaultRoot: string,
  notePath: string,
  pathId?: string
): Promise<{ changed: boolean; missing: boolean }> {
  return Effect.runPromise(redactOkfMemoryLogForPathEffect(vaultRoot, notePath, pathId));
}
