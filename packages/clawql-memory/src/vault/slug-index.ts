/**
 * Vault-relative Markdown listing + slug → path map (same rules as memory_recall).
 *
 * Listing always walks the full tree, then **sorts by path** before applying any
 * positive `maxFiles` ceiling (C7). `maxFiles <= 0` means uncapped (S1 option 2 default).
 */

import { readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { slugifyTitle } from "../ingest/slug.js";
import { stripVaultFrontmatter } from "./markdown.js";
import { Effect } from "effect";

async function listVaultMarkdownRelPathsImpl(
  vaultAbs: string,
  subRel: string,
  maxFiles: number
): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    const abs = join(vaultAbs, rel);
    const entries = await readdir(abs, { withFileTypes: true });
    // Stable dirent order reduces FS churn; final path sort is the C7 guarantee.
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(nextRel);
      } else if (
        e.isFile() &&
        (extname(e.name).toLowerCase() === ".md" || extname(e.name).toLowerCase() === ".cqk")
      ) {
        out.push(nextRel.replace(/\\/g, "/"));
      }
    }
  }
  await walk(subRel.replace(/\\/g, "/").replace(/^\/+/, ""));
  out.sort((a, b) => a.localeCompare(b, "en"));
  if (maxFiles > 0 && out.length > maxFiles) return out.slice(0, maxFiles);
  return out;
}

export function listVaultMarkdownRelPathsEffect(
  vaultAbs: string,
  subRel: string,
  maxFiles: number
): Effect.Effect<string[], Error> {
  return Effect.tryPromise({
    try: () => listVaultMarkdownRelPathsImpl(vaultAbs, subRel, maxFiles),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link listVaultMarkdownRelPathsEffect} for Effect callers. */
export async function listVaultMarkdownRelPaths(
  vaultAbs: string,
  subRel: string,
  maxFiles: number
): Promise<string[]> {
  return Effect.runPromise(listVaultMarkdownRelPathsEffect(vaultAbs, subRel, maxFiles));
}

function extractFirstH1Title(markdown: string): string | undefined {
  const body = stripVaultFrontmatter(markdown);
  for (const line of body.split("\n")) {
    if (line.startsWith("# ")) {
      const title = line.slice(2).trim();
      if (title) return title;
    }
  }
  return undefined;
}

export function buildSlugToVaultPath(files: { path: string; text: string }[]): Map<string, string> {
  const slugToPath = new Map<string, string>();
  for (const f of files) {
    const s = slugifyTitle(basename(f.path).replace(/\.(md|cqk)$/i, ""));
    if (!slugToPath.has(s)) slugToPath.set(s, f.path);
    const title = extractFirstH1Title(f.text);
    if (title) {
      const hs = slugifyTitle(title);
      if (!slugToPath.has(hs)) slugToPath.set(hs, f.path);
    }
  }
  return slugToPath;
}
