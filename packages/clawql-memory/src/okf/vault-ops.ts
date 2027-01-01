/**
 * Vault walk operations: OKF v0.2 migrate, lint, and simple query.
 */

import { Effect } from "effect";
import { MemoryError } from "../effect/memory-errors.js";
import { memoryFromPromise } from "../effect/memory-effect-utils.js";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { getObsidianVaultPath } from "../vault/config.js";
import { listVaultMarkdownRelPaths } from "../vault/slug-index.js";
import {
  assertVaultWriteAllowed,
  PolicyVaultWriteRefusedError,
} from "../vault/policy-protected-paths.js";
import { withVaultWriteLock, writeVaultTextFileAtomic } from "../vault/utils.js";
import { migrateOkfFrontmatterToV02, parseVaultFrontmatter } from "./frontmatter.js";
import { lintOkfMarkdown, type OkfLintIssue } from "./lint.js";
import { isEncryptedVaultEnvelope, upsertPathMapEntry } from "../crypto/shred.js";
import { emitMemoryWormEvent, memoryWormCompany } from "./worm-events.js";
import { OKF_FORMAT_VERSION, type OkfStatus } from "./types.js";

export type VaultOpsOptions = {
  vault?: string;
  scanRoot?: string;
  maxFiles?: number;
  dryRun?: boolean;
  json?: boolean;
  checkStale?: boolean;
  requireWormRef?: boolean;
  knownAgentIds?: string[];
  openPrs?: boolean;
  /** Filter expression for query, e.g. `verified.by != human AND type == decision` */
  filter?: string;
  okfVersion?: string;
  /**
   * Test seam: runs after a note is selected for migration and before the vault
   * write lock is acquired. Lets tests erase or change the note deterministically
   * in the scan → locked-write gap (no wall-clock races).
   */
  beforeMigrateLock?: (ctx: { vault: string; rel: string; scannedText: string }) => Promise<void>;
};

function resolveVault(opts: VaultOpsOptions): string {
  const fromOpts = opts.vault?.trim();
  if (fromOpts) return fromOpts;
  const env = getObsidianVaultPath();
  if (env) return env;
  throw new Error("Vault path required: pass --vault DIR or set CLAWQL_OBSIDIAN_VAULT_PATH");
}

function scanRoot(opts: VaultOpsOptions): string {
  if (opts.scanRoot !== undefined) return opts.scanRoot;
  const v = process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
  if (v === undefined) return "Memory";
  const t = v.trim();
  return t === "" ? "" : t;
}

async function loadVaultNotes(
  vaultAbs: string,
  root: string,
  maxFiles: number
): Promise<Array<{ rel: string; text: string }>> {
  const rels = await listVaultMarkdownRelPaths(vaultAbs, root, maxFiles);
  const out: Array<{ rel: string; text: string }> = [];
  for (const rel of rels) {
    const b = basename(rel).toLowerCase();
    if (b === "index.md" || b === "log.md" || b.startsWith("_index_")) continue;
    try {
      const text = await readFile(join(vaultAbs, rel), "utf8");
      out.push({ rel, text });
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

export type MigrateResult = {
  ok: boolean;
  vault: string;
  scanned: number;
  migrated: number;
  unchanged: number;
  /** Notes skipped because the C19 policy write gate refused them (CC2). */
  skippedPolicy: number;
  /**
   * Notes that needed migration at scan time but were gone or changed under the
   * vault lock (erase / concurrent edit raced the walk) — not rewritten, no
   * path-map upsert.
   */
  skippedConcurrent: number;
  /**
   * Crypto-shred envelopes already on disk — never re-frontmattered (would
   * corrupt ciphertext / double-encrypt on write).
   */
  /** Notes already in crypto-shred envelope form (byte-identical skip). */
  skippedEncrypted: number;
  dryRun: boolean;
  files: string[];
  /** Paths that needed migration but were refused by the policy write gate. */
  skippedPolicyFiles?: string[];
};

/** Non-destructive OKF v0.2 frontmatter migration across the vault. */
export function migrateVaultToOkfV02Effect(
  opts: VaultOpsOptions = {}
): Effect.Effect<MigrateResult, MemoryError> {
  return memoryFromPromise(async () => {
    const company = memoryWormCompany();
    const version = (opts.okfVersion ?? "0.2").trim();
    if (version !== "0.2" && version !== OKF_FORMAT_VERSION) {
      throw new Error(`Unsupported --okf-version ${JSON.stringify(version)} (only 0.2)`);
    }
    const vault = resolveVault(opts);
    const root = scanRoot(opts);
    const maxFiles = opts.maxFiles ?? 50_000;
    const notes = await loadVaultNotes(vault, root, maxFiles);
    const files: string[] = [];
    const skippedPolicyFiles: string[] = [];
    let migrated = 0;
    let unchanged = 0;
    let skippedPolicy = 0;
    let skippedConcurrent = 0;
    let skippedEncrypted = 0;

    for (const note of notes) {
      // Crypto-shred envelopes are not OKF markdown — rewriting frontmatter would
      // drop clawql_crypto / note_id and risk double-encrypt on the write path.
      if (isEncryptedVaultEnvelope(note.text)) {
        skippedEncrypted++;
        continue;
      }

      const titleFallback = basename(note.rel).replace(/\.(md|cqk)$/i, "");
      const next = migrateOkfFrontmatterToV02(note.text, titleFallback);
      if (next === note.text) {
        unchanged++;
        continue;
      }

      // CC2: skip + report when C19 would refuse the write (dry-run and live).
      const policy = await assertVaultWriteAllowed({ path: note.rel, content: next });
      if (policy.protected) {
        skippedPolicy++;
        skippedPolicyFiles.push(note.rel);
        continue;
      }

      if (opts.dryRun) {
        migrated++;
        files.push(note.rel);
        continue;
      }

      if (opts.beforeMigrateLock) {
        await opts.beforeMigrateLock({ vault, rel: note.rel, scannedText: note.text });
      }

      // Hold the vault lock across re-read → write → path-map upsert so an erase
      // that lands mid-walk cannot resurrect a deleted note's pathId/key.
      const outcome = await withVaultWriteLock(
        vault,
        async (): Promise<"ok" | "skip" | "policy"> => {
          let current: string;
          try {
            current = await readFile(join(vault, note.rel), "utf8");
          } catch {
            return "skip";
          }
          if (current !== note.text) return "skip";
          try {
            await writeVaultTextFileAtomic(vault, note.rel, next);
          } catch (e) {
            if (e instanceof PolicyVaultWriteRefusedError) return "policy";
            throw e;
          }
          const mapped = await upsertPathMapEntry(vault, { path: note.rel });
          await emitMemoryWormEvent(
            {
              kind: "MEMORY_MIGRATED",
              at: new Date().toISOString(),
              pathId: mapped.pathId,
              detail: { okf_version: OKF_FORMAT_VERSION },
              ...company,
            },
            { vaultRoot: vault }
          );
          return "ok";
        }
      );

      if (outcome === "skip") {
        skippedConcurrent++;
        continue;
      }
      if (outcome === "policy") {
        skippedPolicy++;
        skippedPolicyFiles.push(note.rel);
        continue;
      }
      migrated++;
      files.push(note.rel);
    }

    return {
      ok: true,
      vault,
      scanned: notes.length,
      migrated,
      unchanged,
      skippedPolicy,
      skippedConcurrent,
      skippedEncrypted,
      dryRun: Boolean(opts.dryRun),
      files,
      ...(skippedPolicyFiles.length ? { skippedPolicyFiles } : {}),
    };
  });
}

/** Promise façade. */
export async function migrateVaultToOkfV02(opts: VaultOpsOptions = {}): Promise<MigrateResult> {
  return Effect.runPromise(migrateVaultToOkfV02Effect(opts));
}

export type LintResult = {
  ok: boolean;
  vault: string;
  scanned: number;
  issues: OkfLintIssue[];
  stalePaths: string[];
  openPrBodies?: Array<{ path: string; title: string; body: string }>;
};

/** Lint all vault notes for OKF v0.2 trust-signal issues. */
export function lintVaultOkfEffect(
  opts: VaultOpsOptions = {}
): Effect.Effect<LintResult, MemoryError> {
  return memoryFromPromise(async () => {
    const vault = resolveVault(opts);
    const root = scanRoot(opts);
    const maxFiles = opts.maxFiles ?? 50_000;
    const notes = await loadVaultNotes(vault, root, maxFiles);
    const issues: OkfLintIssue[] = [];
    const stalePaths: string[] = [];

    for (const note of notes) {
      const requireWorm = opts.requireWormRef === true || note.rel.toLowerCase().endsWith(".cqk");
      const fileIssues = lintOkfMarkdown(note.text, {
        path: note.rel,
        checkStale: opts.checkStale !== false,
        requireWormRef: requireWorm,
        knownAgentIds: opts.knownAgentIds,
      });
      for (const issue of fileIssues) {
        issues.push(issue);
        if (issue.code === "okf.stale_after_passed") stalePaths.push(note.rel);
      }
    }

    const errors = issues.filter((i) => i.severity === "error");
    let openPrBodies: LintResult["openPrBodies"];
    if (opts.openPrs && stalePaths.length > 0) {
      openPrBodies = [...new Set(stalePaths)].map((path) => ({
        path,
        title: `chore(vault): review stale OKF entry ${path}`,
        body: [
          `## Stale OKF entry`,
          ``,
          `\`${path}\` has \`stale_after\` in the past while \`status\` is still \`current\`.`,
          ``,
          `Please review: set \`status: stale|superseded|retracted\`, update content, or extend \`stale_after\`.`,
          ``,
          `Generated by \`clawql memory lint --check-stale --open-prs\`.`,
        ].join("\n"),
      }));
    }

    return {
      ok: errors.length === 0,
      vault,
      scanned: notes.length,
      issues,
      stalePaths: [...new Set(stalePaths)],
      openPrBodies,
    };
  });
}

/** Promise façade. */
export async function lintVaultOkf(opts: VaultOpsOptions = {}): Promise<LintResult> {
  return Effect.runPromise(lintVaultOkfEffect(opts));
}

type QueryRow = {
  path: string;
  type?: string;
  status?: string;
  verifiedBy?: string;
  title?: string;
  correlationId?: string;
};

function matchSimpleFilter(row: QueryRow, filter: string): boolean {
  const expr = filter.trim();
  if (!expr) return true;
  // Support AND-joined equality / != on a small field set (blog example).
  const parts = expr.split(/\s+AND\s+/i).map((p) => p.trim());
  for (const part of parts) {
    const m = part.match(/^(verified\.by|type|status)\s*(==|!=)\s*(.+)$/i);
    if (!m) {
      throw new Error(
        `Unsupported filter fragment ${JSON.stringify(part)} (use verified.by|type|status with ==|!=)`
      );
    }
    const field = m[1]!.toLowerCase();
    const op = m[2]!;
    let expected = m[3]!.trim();
    if (
      (expected.startsWith('"') && expected.endsWith('"')) ||
      (expected.startsWith("'") && expected.endsWith("'"))
    ) {
      expected = expected.slice(1, -1);
    }
    const actual =
      field === "verified.by"
        ? (row.verifiedBy ?? "")
        : field === "type"
          ? (row.type ?? "")
          : (row.status ?? "");
    const eq = actual === expected;
    if (op === "==" ? !eq : eq) return false;
  }
  return true;
}

export type QueryResult = {
  ok: boolean;
  vault: string;
  count: number;
  rows: QueryRow[];
};

/** Query vault notes by simple OKF frontmatter filters. */
export function queryVaultOkfEffect(
  opts: VaultOpsOptions = {}
): Effect.Effect<QueryResult, MemoryError> {
  return memoryFromPromise(async () => {
    const vault = resolveVault(opts);
    const root = scanRoot(opts);
    const maxFiles = opts.maxFiles ?? 50_000;
    const notes = await loadVaultNotes(vault, root, maxFiles);
    const rows: QueryRow[] = [];

    for (const note of notes) {
      const fm = parseVaultFrontmatter(note.text);
      const verified =
        fm.verified && typeof fm.verified === "object" && !Array.isArray(fm.verified)
          ? (fm.verified as Record<string, unknown>)
          : undefined;
      const row: QueryRow = {
        path: note.rel,
        type: typeof fm.type === "string" ? fm.type : undefined,
        status: typeof fm.status === "string" ? (fm.status as OkfStatus) : undefined,
        verifiedBy: typeof verified?.by === "string" ? verified.by : undefined,
        title: typeof fm.title === "string" ? fm.title : undefined,
        correlationId: typeof fm.correlation_id === "string" ? fm.correlation_id : undefined,
      };
      if (matchSimpleFilter(row, opts.filter ?? "")) {
        rows.push(row);
      }
    }

    return { ok: true, vault, count: rows.length, rows };
  });
}

/** Promise façade. */
export async function queryVaultOkf(opts: VaultOpsOptions = {}): Promise<QueryResult> {
  return Effect.runPromise(queryVaultOkfEffect(opts));
}

/** Build a map of correlation_id → OKF trust fields for export filtering. */
export type OkfTrustByCorrelation = Map<
  string,
  {
    path: string;
    status?: string;
    verifiedBy?: string;
    staleAfter?: string;
  }
>;

export function loadOkfTrustByCorrelationIdEffect(
  opts: VaultOpsOptions = {}
): Effect.Effect<OkfTrustByCorrelation, MemoryError> {
  return memoryFromPromise(async () => {
    const vault = resolveVault(opts);
    const root = scanRoot(opts);
    const maxFiles = opts.maxFiles ?? 50_000;
    const notes = await loadVaultNotes(vault, root, maxFiles);
    const map: OkfTrustByCorrelation = new Map();
    for (const note of notes) {
      const fm = parseVaultFrontmatter(note.text);
      const cid = typeof fm.correlation_id === "string" ? fm.correlation_id.trim() : "";
      if (!cid) continue;
      const verified =
        fm.verified && typeof fm.verified === "object" && !Array.isArray(fm.verified)
          ? (fm.verified as Record<string, unknown>)
          : undefined;
      map.set(cid, {
        path: note.rel,
        status: typeof fm.status === "string" ? fm.status : undefined,
        verifiedBy: typeof verified?.by === "string" ? verified.by : undefined,
        staleAfter: typeof fm.stale_after === "string" ? fm.stale_after : undefined,
      });
    }
    return map;
  });
}

/** Promise façade. */
export async function loadOkfTrustByCorrelationId(
  opts: VaultOpsOptions = {}
): Promise<OkfTrustByCorrelation> {
  return Effect.runPromise(loadOkfTrustByCorrelationIdEffect(opts));
}
