/**
 * Read-only list + search over org-scoped vault notes under $CLAWQL_HOME/Memory.
 * Multi-tenant: $CLAWQL_HOME/orgs/<orgId>/Memory/…
 *
 * Launch product decision: org members keep the same read access as today, but
 * `ifc_labels` / `clawql-tainted` frontmatter must be visible badges — never
 * silently stripped. No new ACL in this pass.
 */
import { Effect } from "effect";
import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";

import { canReadNoteMarkdown } from "clawql-memory/visibility/can-read-note";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const MEMORY_VIEWER_MAX_NOTES = 500;
export const MEMORY_VIEWER_CAP_MESSAGE = "Showing first 500 notes";

export const CLAWQL_TAINTED_TAG = "clawql-tainted";

export type VaultMemoryNote = {
  readonly id: string;
  readonly kind: "NOTE";
  readonly title: string;
  readonly summary: string;
  readonly badge: "Note" | "Tainted";
  readonly badgeTone: "neutral" | "warn";
  /** Visible IFC / taint labels from frontmatter (never silently stripped). */
  readonly labels: readonly string[];
  /** Full text used for search (not always returned to clients). */
  readonly body: string;
  readonly path: string;
};

export type VaultMemoryList = {
  readonly notes: readonly VaultMemoryNote[];
  /** True when the vault had more notes than MEMORY_VIEWER_MAX_NOTES. */
  readonly capped: boolean;
};

const SUMMARY_CHARS = 220;

export const resolveOrgMemoryRootEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Memory"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function splitFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  if (!raw.startsWith("---\n")) return { frontmatter: null, body: raw };
  const end = raw.indexOf("\n---\n", 4);
  if (end === -1) return { frontmatter: null, body: raw };
  return {
    frontmatter: raw.slice(4, end),
    body: raw.slice(end + 5),
  };
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((t): t is string => typeof t === "string" && !!t.trim())
      .map((t) => t.trim());
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

/**
 * Minimal frontmatter reader for IFC / taint labels.
 * Supports `ifc_labels: [...]`, `ifc_labels: "x"`, and `tags: [...]` including clawql-tainted.
 */
export function readNoteLabelsFromFrontmatter(raw: string): string[] {
  const { frontmatter } = splitFrontmatter(raw);
  if (!frontmatter) return [];
  const labels = new Set<string>();

  const ifcMatch = frontmatter.match(/^ifc_labels:\s*(.+)$/m);
  if (ifcMatch?.[1]) {
    const rest = ifcMatch[1].trim();
    if (rest.startsWith("[")) {
      try {
        const parsed = JSON.parse(rest.replace(/'/g, '"')) as unknown;
        for (const l of asStringList(parsed)) labels.add(l);
      } catch {
        // fall through to scalar / quoted
      }
    }
    if (labels.size === 0) {
      const scalar = rest.replace(/^["']|["']$/g, "").trim();
      if (scalar && !scalar.startsWith("[")) labels.add(scalar);
    }
  }

  const tagsMatch = frontmatter.match(/^tags:\s*(.+)$/m);
  if (tagsMatch?.[1]) {
    const rest = tagsMatch[1].trim();
    let tags: string[] = [];
    if (rest.startsWith("[")) {
      try {
        tags = asStringList(JSON.parse(rest.replace(/'/g, '"')) as unknown);
      } catch {
        tags = [];
      }
    } else {
      const scalar = rest.replace(/^["']|["']$/g, "").trim();
      if (scalar) tags = [scalar];
    }
    for (const t of tags) {
      if (t === CLAWQL_TAINTED_TAG || t.toLowerCase().includes("tainted")) {
        labels.add(t);
      }
    }
  }

  // Inline `clawql-tainted` anywhere in frontmatter as a last resort.
  if (/\bclawql-tainted\b/.test(frontmatter)) {
    labels.add(CLAWQL_TAINTED_TAG);
  }

  return [...labels];
}

function titleFromNote(pathRel: string, body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) {
      const h1 = trimmed.slice(2).trim();
      if (h1) return h1;
    }
    if (trimmed.length > 0) break;
  }
  return basename(pathRel).replace(/\.(md|cqk)$/i, "");
}

function summaryFromBody(body: string): string {
  const plain = body
    .replace(/^#+\s+/gm, "")
    .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "Empty note";
  if (plain.length <= SUMMARY_CHARS) return plain;
  return `${plain.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`;
}

async function listMarkdownRelPaths(rootAbs: string): Promise<{
  paths: string[];
  capped: boolean;
}> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    const abs = rel ? join(rootAbs, rel) : rootAbs;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw e;
    }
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
  await walk("");
  out.sort((a, b) => a.localeCompare(b, "en"));
  const capped = out.length > MEMORY_VIEWER_MAX_NOTES;
  return {
    paths: capped ? out.slice(0, MEMORY_VIEWER_MAX_NOTES) : out,
    capped,
  };
}

function noteFromFile(pathUnderMemory: string, raw: string): VaultMemoryNote {
  const vaultRel = `Memory/${pathUnderMemory}`.replace(/\\/g, "/");
  const { body: stripped } = splitFrontmatter(raw);
  const body = stripped.trim();
  const labels = readNoteLabelsFromFrontmatter(raw);
  const tainted = labels.some(
    (l) =>
      l === CLAWQL_TAINTED_TAG ||
      l.toLowerCase().includes("untrusted") ||
      l.toLowerCase().includes("tainted")
  );
  return {
    id: vaultRel,
    kind: "NOTE",
    title: titleFromNote(pathUnderMemory, body),
    summary: summaryFromBody(body),
    badge: tainted ? "Tainted" : "Note",
    badgeTone: tainted ? "warn" : "neutral",
    labels,
    body,
    path: vaultRel,
  };
}

/** List vault notes for one org home. Missing Memory/ → empty (honest empty org). */
export const listOrgVaultNotesEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly requesterUserId?: string | null;
}): Effect.Effect<VaultMemoryList, Error> =>
  Effect.gen(function* () {
    const root = yield* resolveOrgMemoryRootEffect(input);
    const listed = yield* Effect.tryPromise({
      try: () => listMarkdownRelPaths(root),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const notes: VaultMemoryNote[] = [];
    for (const rel of listed.paths) {
      const note = yield* Effect.tryPromise({
        try: async () => {
          const raw = await readFile(join(root, rel), "utf8");
          const { isSharedCatalogPath, redactCatalogMarkdownForRequester } =
            await import("clawql-memory/visibility/catalog-redact");
          if (isSharedCatalogPath(rel)) {
            const redacted = await redactCatalogMarkdownForRequester({
              vault: join(root, ".."),
              markdown: raw,
              requesterUserId: input.requesterUserId ?? null,
            });
            return noteFromFile(rel, redacted);
          }
          if (!canReadNoteMarkdown(raw, input.requesterUserId ?? null)) return null;
          return noteFromFile(rel, raw);
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.catch(() => Effect.succeed(null as VaultMemoryNote | null)));
      if (note) notes.push(note);
    }
    return { notes, capped: listed.capped };
  });

export function filterVaultNotes(
  notes: readonly VaultMemoryNote[],
  input?: { readonly query?: string; readonly kind?: string }
): VaultMemoryNote[] {
  const q = (input?.query ?? "").trim().toLowerCase();
  const kind = (input?.kind ?? "all").trim().toUpperCase();
  return notes.filter((row) => {
    if (kind && kind !== "ALL" && row.kind !== kind) return false;
    if (!q) return true;
    return (
      row.title.toLowerCase().includes(q) ||
      row.summary.toLowerCase().includes(q) ||
      row.id.toLowerCase().includes(q) ||
      row.body.toLowerCase().includes(q) ||
      row.labels.some((l) => l.toLowerCase().includes(q))
    );
  });
}

export const getOrgVaultNoteEffect = (
  id: string,
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly requesterUserId?: string | null;
  }
): Effect.Effect<VaultMemoryNote | null, Error> =>
  Effect.gen(function* () {
    const wanted = id.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!wanted || wanted.includes("..") || wanted.includes("\0")) return null;
    const relUnderMemory = wanted.startsWith("Memory/") ? wanted.slice("Memory/".length) : wanted;
    if (!relUnderMemory) return null;
    const ext = extname(relUnderMemory).toLowerCase();
    if (ext !== ".md" && ext !== ".cqk") return null;

    const root = yield* resolveOrgMemoryRootEffect(input);
    const rootAbs = resolve(root);
    const noteAbs = resolve(rootAbs, relUnderMemory);
    if (!noteAbs.startsWith(`${rootAbs}${sep}`)) return null;

    return yield* Effect.tryPromise({
      try: async () => {
        const raw = await readFile(noteAbs, "utf8");
        const { isSharedCatalogPath, redactCatalogMarkdownForRequester } =
          await import("clawql-memory/visibility/catalog-redact");
        if (isSharedCatalogPath(relUnderMemory)) {
          const redacted = await redactCatalogMarkdownForRequester({
            vault: join(rootAbs, ".."),
            markdown: raw,
            requesterUserId: input.requesterUserId ?? null,
          });
          return noteFromFile(relUnderMemory, redacted);
        }
        if (!canReadNoteMarkdown(raw, input.requesterUserId ?? null)) return null;
        return noteFromFile(relUnderMemory, raw);
      },
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null as VaultMemoryNote | null)));
  });
