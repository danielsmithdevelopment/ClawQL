/**
 * Auto-generated vault index pages — `_INDEX_{Provider}.md` + OKF `index.md` under the recall scan root
 * (GitHub #38, ADR 0009 OKF).
 */

import { createHash } from "node:crypto";
import { basename, dirname } from "node:path/posix";
import { readVaultTextFile, writeVaultTextFileAtomic } from "./utils.js";
import { listVaultMarkdownRelPaths } from "./slug-index.js";
import { stripVaultFrontmatter } from "./markdown.js";
import { Effect } from "effect";

function envInt(key: string, def: number): number {
  const v = process.env[key]?.trim();
  if (!v) return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function defaultScanRoot(): string {
  const v = process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
  if (v === undefined) return "Memory";
  const t = v.trim();
  return t === "" ? "" : t;
}

function isIndexPagePath(rel: string): boolean {
  const b = basename(rel);
  if (b.toLowerCase() === "index.md" || b.toLowerCase() === "log.md") return true;
  return b.startsWith("_INDEX_") && b.toLowerCase().endsWith(".md");
}

type Row = { rel: string; title: string };

function noteTitleFromMarkdown(rel: string, text: string): string {
  const body = stripVaultFrontmatter(text);
  for (const line of body.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith("# ")) {
      const title = t.slice(2).trim();
      if (title) return title;
    }
  }
  return basename(rel, ".md").replace(/-/g, " ");
}

/** Machine-readable row list — survives titles with `]` and paths with `)`. */
const CATALOG_JSON_RE = /<!--\s*clawql-catalog-json:(\[[\s\S]*?\])\s*-->/g;

/**
 * Last match of a global regex (planted title/comment spoofs earlier in the
 * visible list must not win over the trailing machine block).
 */
function matchLast(re: RegExp, text: string): RegExpMatchArray | null {
  let last: RegExpMatchArray | null = null;
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) last = m;
  return last;
}

/**
 * Keep `-->` / tags from terminating the HTML comment early; JSON.parse restores them.
 * Exported for P14 round-trip properties.
 */
export function catalogJsonForHtmlComment(payload: unknown): string {
  return JSON.stringify(payload).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

/** Embed catalog rows in a closed HTML comment. Exported for P14. */
export function catalogMachineBlock(rows: readonly { rel: string; title: string }[]): string {
  const payload = rows.map((r) => ({ rel: r.rel, title: r.title }));
  return `<!-- clawql-catalog-json:${catalogJsonForHtmlComment(payload)} -->`;
}

/** Parse `clawql-catalog-json` rows from index markdown. Exported for P14. */
export function parseCatalogMachineBlock(markdown: string): Row[] | null {
  // Prefer the *last* machine block so a note title that embeds
  // `<!-- clawql-catalog-json:… -->` in the visible list cannot plant the catalog.
  const m = matchLast(CATALOG_JSON_RE, markdown);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as unknown;
    if (!Array.isArray(parsed)) return null;
    const rows: Row[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rel = String((item as { rel?: unknown }).rel ?? "")
        .trim()
        .replace(/\\/g, "/");
      const title = String((item as { title?: unknown }).title ?? "").trim();
      if (!rel || isIndexPagePath(rel)) continue;
      rows.push({
        rel,
        title: title || basename(rel, ".md").replace(/-/g, " "),
      });
    }
    return rows;
  } catch {
    return null;
  }
}

/**
 * Legacy by-folder bullets: `- [[Title]] \`(rel/path.md)\``.
 * Incomplete for titles containing `]` or paths containing `)` — prefer machine block.
 */
function parseCatalogRowsFromLegacyBullets(markdown: string): Row[] {
  const rows: Row[] = [];
  const re = /^- \[\[([^\]]*)\]\] `\(([^)`]+)\)`\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const title = m[1]!.trim();
    const rel = m[2]!.trim().replace(/\\/g, "/");
    if (!rel || isIndexPagePath(rel)) continue;
    rows.push({ rel, title: title || basename(rel, ".md").replace(/-/g, " ") });
  }
  return rows;
}

/** Prefer JSON machine block; fall back to legacy bullets. Requires clawql-index fingerprint. */
function parseCatalogRowsFromIndexMarkdown(markdown: string): Row[] | null {
  if (!fingerprintFromExisting(markdown)) return null;
  const fromMachine = parseCatalogMachineBlock(markdown);
  if (fromMachine) return fromMachine;
  return parseCatalogRowsFromLegacyBullets(markdown);
}

function rowsFromLexicalUpserts(
  upserts: readonly { path: string; text: string }[] | undefined,
  indexRel: string,
  okfIndexRel: string
): Row[] {
  if (!upserts?.length) return [];
  const out: Row[] = [];
  for (const u of upserts) {
    const rel = u.path.replace(/\\/g, "/");
    if (isIndexPagePath(rel) || rel === indexRel || rel === okfIndexRel) continue;
    out.push({ rel, title: noteTitleFromMarkdown(rel, u.text) });
  }
  return out;
}

/** Parent path for grouping (POSIX, vault-relative). */
function folderKeyForRel(rel: string): string {
  const n = rel.replace(/\\/g, "/");
  const d = dirname(n);
  return d === "." ? "." : d;
}

/**
 * Avoid `]]`, `|`, nested `[`, and HTML comment / tag openers in Obsidian
 * wikilink display text. Titles that embed `<!-- clawql-catalog-json:… -->`
 * or `<!-- clawql-index:… -->` would otherwise plant spoof markers ahead of
 * the real trailing machine blocks (P14 follow-up).
 */
export function safeWikilinkDisplay(title: string): string {
  const t = title.trim() || "Untitled";
  // Neutralize `<`/`>` first so comment/tag openers cannot survive a multi-pass
  // strip (CodeQL: incomplete multi-character sanitization / bad HTML filter).
  return t
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/\[\[/g, "")
    .replace(/\]\]/g, "")
    .replace(/\|/g, "—")
    .trim();
}

function indexFingerprint(rows: { rel: string; title: string }[]): string {
  const h = createHash("sha256");
  for (const r of rows) {
    h.update(r.rel, "utf8");
    h.update("\0", "utf8");
    h.update(r.title, "utf8");
    h.update("\n", "utf8");
  }
  return h.digest("hex");
}

const INDEX_FP_RE = /<!--\s*clawql-index:([a-f0-9]{64})\s*-->/g;

function fingerprintFromExisting(markdown: string): string | null {
  // Last fingerprint wins — same plant-ahead defense as the catalog block.
  const m = matchLast(INDEX_FP_RE, markdown);
  return m ? m[1]! : null;
}

function indexFileRel(scanRoot: string, providerLabel: string): string {
  const t = providerLabel.trim() || "ClawQL";
  const safe = t
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const name = `_INDEX_${safe || "ClawQL"}.md`;
  const root = scanRoot.replace(/\\/g, "/").replace(/^\/+/, "");
  return root ? `${root}/${name}` : name;
}

function okfIndexFileRel(scanRoot: string): string {
  const root = scanRoot.replace(/\\/g, "/").replace(/^\/+/, "");
  return root ? `${root}/index.md` : "index.md";
}

function buildIndexMarkdown(opts: {
  providerLabel: string;
  scanRoot: string;
  rows: Row[];
  folderKeys: string[];
  byFolder: Map<string, Row[]>;
  fp: string;
  /** OKF reserved `index.md` vs legacy `_INDEX_*`. */
  okf: boolean;
}): string {
  const { providerLabel, scanRoot, rows, folderKeys, byFolder, fp, okf } = opts;
  const scanDisplay = scanRoot === "" ? "(vault root)" : `\`${scanRoot}/\``;
  const iso = new Date().toISOString();
  const lines: string[] = [];
  lines.push("---");
  lines.push('type: "index"');
  lines.push(`title: ${JSON.stringify(okf ? "Memory index" : `Index — ${providerLabel}`)}`);
  lines.push(
    `description: ${JSON.stringify(`Auto-generated catalog of notes under ${scanRoot || "vault root"}`)}`
  );
  lines.push("tags: [clawql-ingest, okf-index]");
  lines.push('okf_version: "0.2"');
  lines.push("status: current");
  lines.push(`timestamp: ${JSON.stringify(iso)}`);
  lines.push(`date: ${iso}`);
  lines.push("clawql_generated: provider_index");
  lines.push("clawql_okf: true");
  lines.push("---");
  lines.push("");
  lines.push(okf ? `# Memory index` : `# Index — ${providerLabel}`);
  lines.push("");
  if (okf) {
    lines.push(
      `OKF \`index.md\` catalog for the recall subtree ${scanDisplay}. Updated after **successful \`memory_ingest\`**. Legacy hub: \`_INDEX_{Provider}.md\`. Disable with \`CLAWQL_MEMORY_INDEX_PAGE=0\`.`
    );
  } else {
    lines.push(
      `Auto-generated list of Markdown notes under the recall subtree ${scanDisplay}. Updated after **successful \`memory_ingest\`** (when this feature is enabled). Disable with \`CLAWQL_MEMORY_INDEX_PAGE=0\`.`
    );
  }
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- **Notes:** ${rows.length}`);
  lines.push(`- **Recall subtree:** ${scanDisplay}`);
  lines.push("");
  lines.push("## By folder");
  lines.push("");
  if (rows.length === 0) {
    lines.push("_No notes yet in this subtree._");
    lines.push("");
  } else {
    for (const fk of folderKeys) {
      const label = fk === "." ? "`(paths with no directory segment)`" : `\`${fk}/\``;
      lines.push(`### ${label}`);
      lines.push("");
      for (const r of byFolder.get(fk)!) {
        lines.push(`- [[${safeWikilinkDisplay(r.title)}]] \`(${r.rel})\``);
      }
      lines.push("");
    }
  }
  lines.push(`## All notes (A–Z) (${rows.length})`);
  lines.push("");
  if (rows.length === 0) {
    lines.push("_No notes yet in this subtree._");
    lines.push("");
  } else {
    for (const r of rows) {
      lines.push(`- [[${safeWikilinkDisplay(r.title)}]]`);
    }
    lines.push("");
  }
  lines.push(catalogMachineBlock(rows));
  lines.push(`<!-- clawql-index:${fp} -->`);
  lines.push("");
  return lines.join("\n");
}

async function writeIndexIfChanged(vaultRoot: string, rel: string, body: string): Promise<void> {
  const fp = fingerprintFromExisting(body);
  try {
    const existing = await readVaultTextFile(vaultRoot, rel);
    if (fp && fingerprintFromExisting(existing) === fp) return;
  } catch {
    /* missing */
  }
  try {
    await writeVaultTextFileAtomic(vaultRoot, rel, body);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[clawql-mcp] provider index page write failed (${rel}): ${msg}`);
  }
}

export type UpdateProviderIndexOptions = {
  /**
   * When true (erase path), rebuild even if `CLAWQL_MEMORY_INDEX_PAGE=0`.
   * That flag gates new ingest-driven writes only (DD4).
   */
  readonly forErase?: boolean;
  /**
   * Known plaintext from this ClawQL write (ingest path+body, erase deletes).
   * When set and a warm lexical snapshot exists, the cache is updated in place
   * instead of wiped — next recall stays warm (O(written) vs O(vault)).
   */
  readonly lexicalUpserts?: readonly { path: string; text: string }[];
  readonly lexicalDeletes?: readonly string[];
};

/**
 * After a successful ingest + DB sync, rewrite the provider index page if needed.
 * Also writes OKF **`index.md`** alongside **`_INDEX_{Provider}.md`**.
 * Skips when **`CLAWQL_MEMORY_INDEX_PAGE=0`** unless `forErase` (DD4).
 * Idempotent: no write when content unchanged.
 */
async function updateProviderIndexPageImpl(
  vaultRoot: string,
  opts: UpdateProviderIndexOptions = {}
): Promise<void> {
  const lexicalMod = await import("../recall/lexical-index.js").catch(() => null);
  const catalogDisabled = !opts.forErase && process.env.CLAWQL_MEMORY_INDEX_PAGE?.trim() === "0";

  if (catalogDisabled) {
    // Still refresh lexical cache for the write; skip catalog rewrite.
    if (lexicalMod) {
      if ((opts.lexicalUpserts?.length ?? 0) > 0 || (opts.lexicalDeletes?.length ?? 0) > 0) {
        await lexicalMod.applyLexicalVaultMutation(vaultRoot, {
          upserts: opts.lexicalUpserts,
          deletes: opts.lexicalDeletes,
        });
      } else {
        lexicalMod.bumpLexicalVaultGeneration(vaultRoot);
      }
    }
    return;
  }

  const scanRoot = defaultScanRoot();
  // 0 = uncapped (aligned with memory_recall S1 option 2 / C7).
  const maxFiles = envInt("CLAWQL_MEMORY_RECALL_MAX_FILES", 0);
  const rawLabel = process.env.CLAWQL_MEMORY_INDEX_PROVIDER?.trim();
  const providerLabel = rawLabel && rawLabel.length > 0 ? rawLabel : "ClawQL";

  const indexRel = indexFileRel(scanRoot, providerLabel);
  const okfIndexRel = okfIndexFileRel(scanRoot);
  const hasMutations =
    (opts.lexicalUpserts?.length ?? 0) > 0 || (opts.lexicalDeletes?.length ?? 0) > 0;

  let paths: string[];
  try {
    // Listing is cheap (no decrypt) — always reconcile against disk so Obsidian /
    // sync / git pulls that add or remove notes are reflected without a full title scan.
    paths = await listVaultMarkdownRelPaths(vaultRoot, scanRoot, maxFiles);
  } catch {
    if (lexicalMod) lexicalMod.bumpLexicalVaultGeneration(vaultRoot);
    return;
  }

  const notePaths = paths
    .filter((p) => !isIndexPagePath(p))
    .filter((p) => p !== indexRel && p !== okfIndexRel);
  const deleteSet = new Set((opts.lexicalDeletes ?? []).map((p) => p.replace(/\\/g, "/")));

  // Seed titles from prior catalog + this write's plaintext when available.
  const titleByPath = new Map<string, string>();
  if (hasMutations) {
    let parsed: Row[] | null = null;
    for (const candidate of [okfIndexRel, indexRel]) {
      try {
        parsed = parseCatalogRowsFromIndexMarkdown(await readVaultTextFile(vaultRoot, candidate));
        if (parsed) break;
      } catch {
        /* missing */
      }
    }
    if (parsed) {
      for (const r of parsed) titleByPath.set(r.rel, r.title);
    }
    for (const del of deleteSet) titleByPath.delete(del);
    for (const r of rowsFromLexicalUpserts(opts.lexicalUpserts, indexRel, okfIndexRel)) {
      titleByPath.set(r.rel, r.title);
    }
  }

  const rows: Row[] = [];
  for (const rel of notePaths) {
    // Erase may refresh the catalog before the file unlink lands — honor deletes.
    if (deleteSet.has(rel)) continue;
    const known = titleByPath.get(rel);
    if (known !== undefined) {
      rows.push({ rel, title: known });
      continue;
    }
    // New path (outside ClawQL) or cold catalog: decrypt once for title.
    try {
      const text = await readVaultTextFile(vaultRoot, rel);
      rows.push({ rel, title: noteTitleFromMarkdown(rel, text) });
    } catch {
      /* skip */
    }
  }

  rows.sort((a, b) => a.title.localeCompare(b.title, "en"));

  const byFolder = new Map<string, Row[]>();
  for (const r of rows) {
    const k = folderKeyForRel(r.rel);
    const list = byFolder.get(k);
    if (list) list.push(r);
    else byFolder.set(k, [r]);
  }
  const folderKeys = [...byFolder.keys()].sort((a, b) => a.localeCompare(b, "en"));
  for (const k of folderKeys) {
    byFolder.get(k)!.sort((a, b) => a.title.localeCompare(b.title, "en"));
  }

  const fp = indexFingerprint(rows);
  const legacyBody = buildIndexMarkdown({
    providerLabel,
    scanRoot,
    rows,
    folderKeys,
    byFolder,
    fp,
    okf: false,
  });
  const okfBody = buildIndexMarkdown({
    providerLabel,
    scanRoot,
    rows,
    folderKeys,
    byFolder,
    fp,
    okf: true,
  });

  await writeIndexIfChanged(vaultRoot, indexRel, legacyBody);
  const okfIndexOn = process.env.CLAWQL_MEMORY_OKF_INDEX?.trim() !== "0";
  if (okfIndexOn) {
    await writeIndexIfChanged(vaultRoot, okfIndexRel, okfBody);
  }

  // Lexical warm-cache refresh AFTER catalog writes so fingerprints match disk.
  // EE1: read index pages back through readVaultTextFile (same as the note path)
  // — never trust in-memory legacyBody/okfBody, in case write was skipped or
  // the builder later gains non-row-derived content.
  if (lexicalMod) {
    const upserts = [...(opts.lexicalUpserts ?? [])];
    try {
      upserts.push({ path: indexRel, text: await readVaultTextFile(vaultRoot, indexRel) });
    } catch {
      /* index missing */
    }
    if (okfIndexOn) {
      try {
        upserts.push({
          path: okfIndexRel,
          text: await readVaultTextFile(vaultRoot, okfIndexRel),
        });
      } catch {
        /* okf index missing */
      }
    }
    if (upserts.length > 0 || (opts.lexicalDeletes?.length ?? 0) > 0) {
      await lexicalMod.applyLexicalVaultMutation(vaultRoot, {
        upserts,
        deletes: opts.lexicalDeletes,
      });
    } else {
      lexicalMod.bumpLexicalVaultGeneration(vaultRoot);
    }
  }
}

export function updateProviderIndexPageEffect(
  vaultRoot: string,
  opts: UpdateProviderIndexOptions = {}
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => updateProviderIndexPageImpl(vaultRoot, opts),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link updateProviderIndexPageEffect} for Effect callers. */
export async function updateProviderIndexPage(
  vaultRoot: string,
  opts: UpdateProviderIndexOptions = {}
): Promise<void> {
  return Effect.runPromise(updateProviderIndexPageEffect(vaultRoot, opts));
}
