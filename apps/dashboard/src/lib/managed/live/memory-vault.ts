/**
 * Read-only list + search over org-scoped vault notes under $CLAWQL_HOME/Memory.
 * Multi-tenant: $CLAWQL_HOME/orgs/<orgId>/Memory/…
 */
import { Effect } from "effect";
import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type VaultMemoryNote = {
  readonly id: string;
  readonly kind: "NOTE";
  readonly title: string;
  readonly summary: string;
  readonly badge: "Note";
  readonly badgeTone: "neutral";
  /** Full text used for search (not always returned to clients). */
  readonly body: string;
  readonly path: string;
};

const MAX_NOTES = 500;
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

function stripFrontmatter(raw: string): string {
  if (!raw.startsWith("---\n")) return raw;
  const end = raw.indexOf("\n---\n", 4);
  if (end === -1) return raw;
  return raw.slice(end + 5);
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

async function listMarkdownRelPaths(rootAbs: string): Promise<string[]> {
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
  return out.length > MAX_NOTES ? out.slice(0, MAX_NOTES) : out;
}

function noteFromFile(pathUnderMemory: string, raw: string): VaultMemoryNote {
  const vaultRel = `Memory/${pathUnderMemory}`.replace(/\\/g, "/");
  const body = stripFrontmatter(raw).trim();
  return {
    id: vaultRel,
    kind: "NOTE",
    title: titleFromNote(pathUnderMemory, body),
    summary: summaryFromBody(body),
    badge: "Note",
    badgeTone: "neutral",
    body,
    path: vaultRel,
  };
}

/** List vault notes for one org home. Missing Memory/ → empty (honest empty org). */
export const listOrgVaultNotesEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly VaultMemoryNote[], Error> =>
  Effect.gen(function* () {
    const root = yield* resolveOrgMemoryRootEffect(input);
    const paths = yield* Effect.tryPromise({
      try: () => listMarkdownRelPaths(root),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const notes: VaultMemoryNote[] = [];
    for (const rel of paths) {
      const note = yield* Effect.tryPromise({
        try: async () => {
          const raw = await readFile(join(root, rel), "utf8");
          return noteFromFile(rel, raw);
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.catch(() => Effect.succeed(null as VaultMemoryNote | null)));
      if (note) notes.push(note);
    }
    return notes;
  });

export function filterVaultNotes(
  notes: readonly VaultMemoryNote[],
  input?: { readonly query?: string; readonly kind?: string },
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
      row.body.toLowerCase().includes(q)
    );
  });
}

export const getOrgVaultNoteEffect = (
  id: string,
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  },
): Effect.Effect<VaultMemoryNote | null, Error> =>
  Effect.gen(function* () {
    const wanted = id.trim().replace(/\\/g, "/");
    if (!wanted || wanted.includes("..")) return null;
    const notes = yield* listOrgVaultNotesEffect(input);
    return (
      notes.find((n) => n.id === wanted || n.path === wanted) ??
      notes.find((n) => n.id.endsWith(`/${wanted}`) || n.path.endsWith(`/${wanted}`)) ??
      null
    );
  });
