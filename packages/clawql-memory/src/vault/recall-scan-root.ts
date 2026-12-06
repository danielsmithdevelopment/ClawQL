/**
 * Shared recall scan-root path helpers (OKF log / index / `_INDEX_*`).
 * Keep erase catalog resync, OKF log scrub, and provider-index aligned.
 */
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";

import { resolveVaultPath } from "./utils.js";

/** `CLAWQL_MEMORY_RECALL_SCAN_ROOT` — default `Memory`; empty string = vault root. */
export function memoryRecallScanRoot(): string {
  const v = process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
  if (v === undefined) return "Memory";
  const t = v.trim();
  return t === "" ? "" : t.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function underScanRoot(scanRoot: string, fileName: string): string {
  const root = scanRoot.replace(/\\/g, "/").replace(/^\/+/, "");
  return root ? `${root}/${fileName}` : fileName;
}

export function okfLogFileRel(scanRoot: string = memoryRecallScanRoot()): string {
  return underScanRoot(scanRoot, "log.md");
}

export function okfIndexFileRel(scanRoot: string = memoryRecallScanRoot()): string {
  return underScanRoot(scanRoot, "index.md");
}

export function indexHubFileRel(scanRoot: string, providerLabel: string): string {
  const t = providerLabel.trim() || "ClawQL";
  const safe = t
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const name = `_INDEX_${safe || "ClawQL"}.md`;
  return underScanRoot(scanRoot, name);
}

/**
 * Catalog markdown paths to re-sync after erase: OKF log, OKF index, and any
 * `_INDEX_*.md` hubs under the current recall scan root.
 */
export async function listCatalogMarkdownRelsForErase(
  vaultRoot: string,
  providerLabel = process.env.CLAWQL_MEMORY_INDEX_PROVIDER?.trim() || "ClawQL"
): Promise<string[]> {
  const scan = memoryRecallScanRoot();
  const rels = new Set<string>([
    okfLogFileRel(scan),
    okfIndexFileRel(scan),
    indexHubFileRel(scan, providerLabel),
  ]);

  const absDir = scan ? resolveVaultPath(vaultRoot, scan) : vaultRoot;
  try {
    const entries = await readdir(absDir);
    for (const name of entries) {
      if (name.startsWith("_INDEX_") && name.toLowerCase().endsWith(".md")) {
        rels.add(underScanRoot(scan, name));
      }
    }
  } catch {
    /* scan root may not exist yet */
  }

  // Stable order for hashing / tests.
  return [...rels].sort((a, b) => a.localeCompare(b));
}

/** Absolute directory for the recall scan root (vault root when scan is empty). */
export function recallScanRootAbs(vaultRoot: string): string {
  const scan = memoryRecallScanRoot();
  return scan ? resolveVaultPath(vaultRoot, scan) : vaultRoot;
}

export function isCatalogIndexBasename(name: string): boolean {
  const b = basename(name);
  if (b.toLowerCase() === "index.md" || b.toLowerCase() === "log.md") return true;
  return b.startsWith("_INDEX_") && b.toLowerCase().endsWith(".md");
}

/** @internal test helper — join without going through resolveVaultPath. */
export function joinScanRel(scanRoot: string, ...parts: string[]): string {
  const base = underScanRoot(scanRoot, parts[0] ?? "");
  if (parts.length <= 1) return base;
  return join(base, ...parts.slice(1)).replace(/\\/g, "/");
}
