/**
 * Full memory erasure — vault + derived indexes + crypto-shred key destruction.
 *
 * WORM records opaque pathId + contentHash only (never readable path or body).
 * Erased content hashes land on an export deny-list.
 */

import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import {
  COMPANY_DATA_REGISTRY_VERSION,
  assertRegisteredCompanyDataStoreIds,
  getRegistryCoverageForNoteErasure,
  inferOrgIdFromVaultRoot,
  recordErasedNoteTombstoneEffect,
} from "clawql-core";
import type { Named, PrincipalId, VaultPath } from "clawql-gdp";
import {
  eraseAuthorizedEffect,
  type EraseAuthorized,
  type EraseAuthorizedEvidence,
} from "../proofs/erase-authorized.js";

export { eraseAuthorizedEffect, type EraseAuthorized, type EraseAuthorizedEvidence };

import { getObsidianVaultPath } from "../vault/config.js";
import {
  readVaultFileRaw,
  readVaultTextFile,
  resolveVaultPath,
  withVaultWriteLock,
} from "../vault/utils.js";
import { deleteDocumentFromMemoryDb, resyncMemoryCatalogAfterErase } from "../db/memory-db.js";
import { deletePostgresChunkVectorsByPaths } from "../vector/pgvector.js";
import { deleteOntologyRowsByVaultNotePath } from "../ontology/ontology-erase.js";
import {
  appendErasureDenyEffect,
  appendErasureTombstoneEffect,
  deletePathMapEntry,
  destroyNoteKey,
  extractNoteIdFromEnvelope,
  isEncryptedVaultEnvelope,
  lookupPathMapByPath,
  memoryCryptoShredEnabled,
  sha256Hex,
  upsertPathMapEntry,
} from "../crypto/shred.js";
import { emitMemoryWormEventEffect } from "../okf/worm-events.js";
import { memoryGitBackendEnabled } from "../vault/git-backend.js";

export type MemoryEraseInput = {
  /** Vault-relative path, e.g. Memory/eng/note.md */
  path: string;
  /** Optional vault-relative original document path, e.g. Documents/<sha256>.pdf */
  originalRelPath?: string;
  correlationId?: string;
  /**
   * Optional caller guard consulted before unlinking a shared `Documents/<sha256>.<ext>`
   * original referenced by the erased note. Return `true` to keep the file (for example,
   * while an active background document job or upload record still references that hash).
   */
  isDocumentOriginalStillInUse?: (
    originalRel: string,
    sha256: string
  ) => Promise<boolean> | boolean;
};

export type MemoryEraseStores = {
  vault: boolean;
  memoryDb: boolean;
  pgvector: boolean;
  ontology: boolean;
  /** Per-note encryption key destroyed (crypto-shred). */
  cryptoKey: boolean;
  /** Readable path row removed from erasable path-map. */
  pathMap: boolean;
  /** OKF `log.md` lines naming the note redacted. */
  okfLog: boolean;
  /** Provider / OKF `index.md` rebuilt without the note. */
  indexPage: boolean;
};

export type MemoryEraseResult = {
  ok: boolean;
  /**
   * Primary stores erased, but OKF log scrub and/or index rebuild failed (DD5).
   * Callers and WORM must treat catalog privacy as incomplete.
   */
  incomplete?: boolean;
  incompleteReasons?: string[];
  /** Opaque id for WORM / Evidence — never the readable vault path. */
  pathId?: string;
  /** SHA-256 of prior plaintext body. */
  contentHash?: string;
  noteId?: string;
  erased?: MemoryEraseStores;
  /** Deny-list path for export jobs. */
  denyListUpdated?: boolean;
  exportNote?: string;
  /** Canonical company data store registry version applied during note erasure (T35-2). */
  registryVersion?: string;
  /** Canonical registry store IDs executed during this note erasure. */
  executedRegistryStoreIds?: readonly string[];
  error?: string;
};

function normalizeRelPath(path: string): string {
  const cleaned = path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some((p) => p === "..")) {
    throw new Error(`Invalid vault-relative path: ${path}`);
  }
  return cleaned;
}

type EraseLockState = {
  contentHash?: string;
  noteId?: string;
  vaultErased: boolean;
  cryptoKeyDestroyed: boolean;
  pathMapDeleted: boolean;
  pathId?: string;
  /** True when the on-disk note was a crypto-shred envelope before erase. */
  wasEncryptedEnvelope: boolean;
  /**
   * True when git history for this path contains a non-envelope (plaintext) blob
   * (audit U3 — crypto-shred enabled after a plaintext commit).
   */
  gitHistoryHadPlaintext: boolean;
  memoryDbErased: boolean;
  pgvectorErased: boolean;
  ontologyErased: boolean;
  okfLogRedacted: boolean;
  indexPageRebuilt: boolean;
  okfLogError?: string;
  indexPageError?: string;
};

/** Probe git history for any plaintext (non-envelope) revision of `rel` (audit U3). */
async function gitHistoryHadPlaintextBlob(vault: string, rel: string): Promise<boolean> {
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(
      "git",
      ["-C", vault, "log", "--all", "--pretty=format:%H", "--", rel],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    const shas = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sha of shas) {
      try {
        const { stdout: blob } = await execFileAsync(
          "git",
          ["-C", vault, "show", `${sha}:${rel}`],
          { maxBuffer: 8 * 1024 * 1024 }
        );
        if (blob && !isEncryptedVaultEnvelope(blob)) return true;
      } catch {
        /* blob missing at this revision */
      }
    }
  } catch {
    /* not a git vault */
  }
  return false;
}

function causeMessage(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error) return squashed.message;
  return String(squashed);
}

const DOCUMENT_ORIGINAL_REF_RE = /\bDocuments\/[a-f0-9]{64}\.[a-z0-9]{1,12}\b/gi;
const DOCUMENT_ORIGINAL_SHA_RE = /^Documents\/([a-f0-9]{64})\.[a-z0-9]{1,12}$/i;

function extractDocumentOriginalRefs(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(DOCUMENT_ORIGINAL_REF_RE)) {
    if (match[0]) out.add(match[0]);
  }
  return [...out];
}

async function deleteUnreferencedDocumentOriginals(
  vault: string,
  candidates: readonly string[],
  isDocumentOriginalStillInUse?: MemoryEraseInput["isDocumentOriginalStillInUse"]
): Promise<void> {
  if (candidates.length === 0) return;
  const { listVaultMarkdownRelPaths } = await import("../vault/slug-index.js");
  const stillReferenced = new Set<string>();
  try {
    const remainingPaths = await listVaultMarkdownRelPaths(vault, "Memory", 0);
    for (const rel of remainingPaths) {
      try {
        const text = await readVaultTextFile(vault, rel);
        for (const ref of extractDocumentOriginalRefs(text)) {
          stillReferenced.add(ref.toLowerCase());
        }
      } catch {
        continue;
      }
    }
  } catch {
    // If we cannot scan Memory/, stay conservative and avoid deleting shared originals.
    return;
  }
  for (const originalRel of candidates) {
    if (stillReferenced.has(originalRel.toLowerCase())) continue;
    if (isDocumentOriginalStillInUse) {
      const sha = DOCUMENT_ORIGINAL_SHA_RE.exec(originalRel)?.[1]?.toLowerCase() ?? "";
      let stillInUse: boolean;
      try {
        stillInUse = Boolean(await isDocumentOriginalStillInUse(originalRel, sha));
      } catch {
        // Conservative fail-safe: if the guard fails, keep the shared original.
        stillInUse = true;
      }
      if (stillInUse) continue;
    }
    try {
      const absOriginal = resolveVaultPath(vault, originalRel);
      await unlink(absOriginal);
    } catch {
      // Missing original is already gone.
    }
  }
}

/** Absolute IO inside the vault write lock (Promise only at this host edge). */
async function eraseUnderVaultLock(
  vault: string,
  rel: string,
  state: EraseLockState,
  isDocumentOriginalStillInUse?: MemoryEraseInput["isDocumentOriginalStillInUse"]
): Promise<void> {
  let referencedOriginals: string[] = [];
  try {
    const body = await readVaultTextFile(vault, rel);
    state.contentHash = sha256Hex(body);
    referencedOriginals = extractDocumentOriginalRefs(body);
  } catch {
    try {
      const raw = await readVaultFileRaw(vault, rel);
      if (isEncryptedVaultEnvelope(raw)) {
        state.noteId = extractNoteIdFromEnvelope(raw);
        const hashLine = raw.match(/content_hash:\s*sha256:([a-f0-9]{64})/i);
        if (hashLine?.[1]) state.contentHash = hashLine[1];
      }
    } catch {
      /* missing */
    }
  }

  try {
    const raw = await readVaultFileRaw(vault, rel);
    if (isEncryptedVaultEnvelope(raw)) {
      state.wasEncryptedEnvelope = true;
      state.noteId = state.noteId ?? extractNoteIdFromEnvelope(raw);
    }
  } catch {
    /* missing */
  }

  // U3: inspect history before unlink — plaintext commits survive crypto-shred.
  state.gitHistoryHadPlaintext = await gitHistoryHadPlaintextBlob(vault, rel);

  const mapped = await lookupPathMapByPath(vault, rel);
  state.pathId = mapped?.pathId;
  state.noteId = state.noteId ?? mapped?.noteId;
  if (!state.contentHash && mapped?.contentHash) state.contentHash = mapped.contentHash;
  if (!state.pathId) {
    const created = await upsertPathMapEntry(vault, {
      path: rel,
      noteId: state.noteId,
      contentHash: state.contentHash,
    });
    state.pathId = created.pathId;
  }

  const abs = resolveVaultPath(vault, rel);
  try {
    await unlink(abs);
    state.vaultErased = true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/ENOENT|no such file/i.test(msg)) throw e;
  }

  if (referencedOriginals.length > 0) {
    await deleteUnreferencedDocumentOriginals(
      vault,
      referencedOriginals,
      isDocumentOriginalStillInUse
    );
  }

  if (state.noteId) {
    state.cryptoKeyDestroyed = await destroyNoteKey(vault, state.noteId);
  } else if (memoryCryptoShredEnabled()) {
    state.cryptoKeyDestroyed = false;
  }

  const removed = await deletePathMapEntry(vault, rel);
  state.pathMapDeleted = Boolean(removed);
  if (removed?.pathId) state.pathId = removed.pathId;

  try {
    await deleteDocumentFromMemoryDb(vault, rel);
    state.memoryDbErased = true;
  } catch {
    state.memoryDbErased = false;
  }
  try {
    await deletePostgresChunkVectorsByPaths([rel]);
    state.pgvectorErased = true;
  } catch {
    state.pgvectorErased = false;
  }
  try {
    const ontology = await deleteOntologyRowsByVaultNotePath(vault, rel);
    // vacuumed=false means DELETEs are on disk but free-page scrub failed —
    // treat as incomplete (not a full clean erase) without rolling back rows.
    state.ontologyErased = ontology.vacuumed;
  } catch {
    state.ontologyErased = false;
  }

  // Drop rebuildable local derived DB caches & WAL/SHM sidecars so pre-erasure
  // pages cannot linger in ontology.db-wal/shm, catalog.sqlite*, schedule.db*,
  // or lab/matters.duckdb* (T35 Decision 7).
  const derivedCleanupCandidates = [
    join(vault, "ontology.db-wal"),
    join(vault, "ontology.db-shm"),
    join(vault, "Memory", "ontology.db-wal"),
    join(vault, "Memory", "ontology.db-shm"),
    join(vault, "catalog.sqlite"),
    join(vault, "catalog.sqlite-wal"),
    join(vault, "catalog.sqlite-shm"),
    join(vault, "schedule.db"),
    join(vault, "schedule.db-wal"),
    join(vault, "schedule.db-shm"),
    join(vault, "lab", "matters.duckdb"),
    join(vault, "lab", "matters.duckdb.wal"),
  ];
  for (const candidate of derivedCleanupCandidates) {
    try {
      await unlink(candidate);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // Best-effort cleanup of optional derived caches; do not abort primary erasure.
      }
    }
  }

  // C6 / DD4: scrub + rebuild always when files exist (off flags gate new writes only).
  try {
    const { redactOkfMemoryLogForPath } = await import("../okf/log.js");
    await redactOkfMemoryLogForPath(vault, rel, state.pathId);
    // Scrub completed without throw — catalog log no longer names this path (or never did).
    state.okfLogRedacted = true;
  } catch (e: unknown) {
    state.okfLogRedacted = false;
    state.okfLogError = e instanceof Error ? e.message : String(e);
  }
  try {
    const { updateProviderIndexPage } = await import("../vault/provider-index.js");
    await updateProviderIndexPage(vault, {
      forErase: true,
      // Drop the erased note from the warm lexical snapshot (keep cache warm).
      lexicalDeletes: [rel],
    });
    state.indexPageRebuilt = true;
  } catch (e: unknown) {
    state.indexPageRebuilt = false;
    state.indexPageError = e instanceof Error ? e.message : String(e);
  }

  // Catalog scrub rewrites log/index on disk; memory.db still holds pre-scrub
  // chunks/wikilinks until we re-sync those paths and VACUUM free pages.
  try {
    await resyncMemoryCatalogAfterErase(vault);
  } catch {
    state.memoryDbErased = false;
  }
}

/**
 * Erase one vault note and every in-tree derived index copy (Effect primary).
 * Crypto-shred: destroy per-note key so git/R2 history ciphertext is unreadable.
 * WORM: pathId + contentHash only.
 *
 * Prefer {@link executeMemoryEraseAuthorizedEffect} at trust boundaries — this
 * core remains for internal callers that already hold EraseAuthorized.
 */
export function executeMemoryEraseCoreEffect(
  input: MemoryEraseInput
): Effect.Effect<MemoryEraseResult> {
  return Effect.gen(function* () {
    const vault = getObsidianVaultPath();
    if (!vault) {
      return { ok: false, error: "CLAWQL_OBSIDIAN_VAULT_PATH is not set" };
    }

    const pathExit = yield* Effect.exit(
      Effect.try({
        try: () => normalizeRelPath(input.path),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      })
    );
    if (Exit.isFailure(pathExit)) {
      return { ok: false, error: causeMessage(pathExit.cause) };
    }
    const rel = pathExit.value;

    // T32 step 4: record the durable backup erasure tombstone BEFORE deleting the
    // note or any derived store. Fail closed if recording fails so the note stays intact.
    const configuredTombstonesPath = process.env.CLAWQL_ERASURE_TOMBSTONES_PATH?.trim();
    const resolvedTombstonesPath = configuredTombstonesPath
      ? undefined
      : join(vault, ".clawql", "backup-erasure-tombstones.json");
    const preTombstoneExit = yield* Effect.exit(
      recordErasedNoteTombstoneEffect({
        orgId: inferOrgIdFromVaultRoot(vault),
        notePath: rel,
        originalRelPath: input.originalRelPath,
        reason: "memory_erase",
        tombstonesPath: resolvedTombstonesPath,
      })
    );
    if (Exit.isFailure(preTombstoneExit)) {
      return {
        ok: false,
        error: causeMessage(preTombstoneExit.cause),
      };
    }

    const state: EraseLockState = {
      vaultErased: false,
      cryptoKeyDestroyed: false,
      pathMapDeleted: false,
      wasEncryptedEnvelope: false,
      gitHistoryHadPlaintext: false,
      memoryDbErased: false,
      pgvectorErased: false,
      ontologyErased: false,
      okfLogRedacted: false,
      indexPageRebuilt: false,
    };

    const lockExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () =>
          withVaultWriteLock(vault, () =>
            eraseUnderVaultLock(vault, rel, state, input.isDocumentOriginalStillInUse)
          ),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      })
    );
    if (Exit.isFailure(lockExit)) {
      return {
        ok: false,
        pathId: state.pathId,
        contentHash: state.contentHash,
        noteId: state.noteId,
        error: causeMessage(lockExit.cause),
      };
    }

    if (state.contentHash && state.pathId) {
      const denyExit = yield* Effect.exit(
        appendErasureDenyEffect(vault, {
          contentHash: state.contentHash!,
          pathId: state.pathId!,
          noteId: state.noteId,
        })
      );
      if (Exit.isFailure(denyExit)) {
        return {
          ok: false,
          pathId: state.pathId,
          contentHash: state.contentHash,
          noteId: state.noteId,
          error: causeMessage(denyExit.cause),
        };
      }
    }

    // Audit 4.07: tombstone so home-sync pull deletes the note instead of restoring it.
    const syncTombstoneExit = yield* Effect.exit(
      appendErasureTombstoneEffect(vault, {
        path: rel,
        pathId: state.pathId,
        contentHash: state.contentHash,
      })
    );
    if (Exit.isFailure(syncTombstoneExit)) {
      return {
        ok: false,
        pathId: state.pathId,
        contentHash: state.contentHash,
        noteId: state.noteId,
        error: causeMessage(syncTombstoneExit.cause),
      };
    }

    // Enrich the pre-recorded backup erasure tombstone with pathId & contentHash (fail closed).
    const postTombstoneExit = yield* Effect.exit(
      recordErasedNoteTombstoneEffect({
        orgId: inferOrgIdFromVaultRoot(vault),
        notePath: rel,
        originalRelPath: input.originalRelPath,
        pathId: state.pathId,
        contentHash: state.contentHash,
        reason: "memory_erase",
        tombstonesPath: resolvedTombstonesPath,
      })
    );
    if (Exit.isFailure(postTombstoneExit)) {
      return {
        ok: false,
        pathId: state.pathId,
        contentHash: state.contentHash,
        noteId: state.noteId,
        error: causeMessage(postTombstoneExit.cause),
      };
    }

    // U3: only claim ciphertext-only history when every git blob was an envelope.
    const gitHistoryRetainsCiphertextOnly =
      state.wasEncryptedEnvelope &&
      state.cryptoKeyDestroyed === true &&
      !state.gitHistoryHadPlaintext;

    const wormExit = yield* Effect.exit(
      emitMemoryWormEventEffect(
        {
          kind: "MEMORY_RETRACTED",
          at: new Date().toISOString(),
          pathId: state.pathId,
          correlationId: input.correlationId,
          // Plain sha256 contentHash — deny-list / wormRef linkage (not keyed).
          wormRef: state.contentHash ? `sha256:${state.contentHash}` : null,
          detail: {
            erasedStores: {
              vault: state.vaultErased,
              memoryDb: state.memoryDbErased,
              pgvector: state.pgvectorErased,
              ontology: state.ontologyErased,
              cryptoKey: state.cryptoKeyDestroyed,
              pathMap: state.pathMapDeleted,
              okfLog: state.okfLogRedacted,
              indexPage: state.indexPageRebuilt,
            },
            incompleteCatalog: Boolean(state.okfLogError || state.indexPageError),
            okfLogError: state.okfLogError ?? null,
            indexPageError: state.indexPageError ?? null,
            contentHash: state.contentHash ?? null,
            noteId: state.noteId ?? null,
            cryptoShred: state.cryptoKeyDestroyed,
            gitHistoryRetainsCiphertextOnly,
            /**
             * DD6: crypto-shred covers note bodies only. Prior git/bucket revisions of
             * `log.md` / `index.md` may still hold plaintext titles until rewritten.
             */
            okfCatalogHistoryMayRetainTitles: true,
            gitBackend: memoryGitBackendEnabled(),
            cryptoShredConfigured: memoryCryptoShredEnabled(),
            teamSyncTombstone: true,
          },
        },
        { vaultRoot: vault }
      )
    );
    if (Exit.isFailure(wormExit)) {
      return {
        ok: false,
        pathId: state.pathId,
        contentHash: state.contentHash,
        noteId: state.noteId,
        error: causeMessage(wormExit.cause),
      };
    }

    const incompleteReasons: string[] = [];
    if (state.okfLogError) incompleteReasons.push(`okfLog: ${state.okfLogError}`);
    if (state.indexPageError) incompleteReasons.push(`indexPage: ${state.indexPageError}`);
    else if (!state.indexPageRebuilt) incompleteReasons.push("indexPage: rebuild skipped");
    // Match memory.db resync: a failed ontology VACUUM leaves free-page residue —
    // surface as incomplete so callers do not treat the erase as fully clean.
    if (!state.ontologyErased) {
      incompleteReasons.push("ontology: erase or VACUUM failed");
    }

    const noteErasureCoverage = getRegistryCoverageForNoteErasure();
    const noteErasureAllowed = new Set(noteErasureCoverage.applicableEntryIds);
    const executedStoreIds = assertRegisteredCompanyDataStoreIds([
      "pg.clawql_erasure_tombstones",
      "obj.out_of_band_erasure_tombstones",
      "state.org.vault_erasure_and_sync_plumbing",
      "fs.memory_notes",
      "fs.documents_originals",
      "fs.crypto_shred_keys_and_path_map",
      ...(state.memoryDbErased || state.ontologyErased ? ["fs.local_sqlite_and_duckdb"] : []),
      ...(state.pgvectorErased ? ["pg.memory_pgvector"] : []),
      "fs.audit_jsonl_and_host_worm",
    ]).filter((id) => noteErasureAllowed.has(id));

    return {
      ok: true,
      incomplete: incompleteReasons.length > 0 ? true : undefined,
      incompleteReasons: incompleteReasons.length > 0 ? incompleteReasons : undefined,
      pathId: state.pathId,
      contentHash: state.contentHash,
      noteId: state.noteId,
      erased: {
        vault: state.vaultErased,
        memoryDb: state.memoryDbErased,
        pgvector: state.pgvectorErased,
        ontology: state.ontologyErased,
        cryptoKey: state.cryptoKeyDestroyed,
        pathMap: state.pathMapDeleted,
        okfLog: state.okfLogRedacted,
        indexPage: state.indexPageRebuilt,
      },
      denyListUpdated: Boolean(state.contentHash && state.pathId),
      registryVersion: COMPANY_DATA_REGISTRY_VERSION,
      executedRegistryStoreIds: executedStoreIds,
      exportNote:
        "Historical training export files on operator disk are out of band; content hash was added to .clawql/erasure-deny.json so new export jobs skip matching hashes. An erasure tombstone was written locally and the next home-sync push publishes it to the shared manifest and deletes the bucket object. Lineage records show which past exports and fine-tuned models included this content — regenerate those if an erasure request requires it. Note: prior git/bucket revisions of log.md and index.md may still hold titles (crypto-shred covers note bodies only).",
    };
  });
}

/**
 * Sensitive: erase / crypto-shred a vault path. Demands EraseAuthorized about
 * the exact named principal + path (gdp-ts). `path.value` must equal `input.path`.
 */
export function executeMemoryEraseAuthorizedEffect<P, V>(
  principal: Named<P, PrincipalId>,
  path: Named<V, VaultPath>,
  _proof: EraseAuthorized<P, V>,
  input: MemoryEraseInput
): Effect.Effect<MemoryEraseResult> {
  return Effect.gen(function* () {
    const rel = input.path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (path.value !== rel) {
      return {
        ok: false,
        error: "Named vault path does not match erase input.path",
      };
    }
    if (!principal.value) {
      return { ok: false, error: "Named principal is required for erase" };
    }
    return yield* executeMemoryEraseCoreEffect({ ...input, path: rel });
  });
}

/** Promise façade for callers that still await erase (unproven — tests / legacy). */
export async function executeMemoryEraseCore(input: MemoryEraseInput): Promise<MemoryEraseResult> {
  return Effect.runPromise(executeMemoryEraseCoreEffect(input));
}

/**
 * Effect entry used by MCP / plugin host boundaries that already minted
 * EraseAuthorized.
 */
export function memoryEraseProgram<P, V>(
  principal: Named<P, PrincipalId>,
  path: Named<V, VaultPath>,
  proof: EraseAuthorized<P, V>,
  input: MemoryEraseInput
): Effect.Effect<MemoryEraseResult, never, never> {
  return executeMemoryEraseAuthorizedEffect(principal, path, proof, input);
}

/** @deprecated Prefer proven {@link memoryEraseProgram} / authorized Effect. */
export async function runMemoryErase(input: MemoryEraseInput): Promise<MemoryEraseResult> {
  return Effect.runPromise(executeMemoryEraseCoreEffect(input));
}

export type MemoryRecoverableProbe = {
  vault: boolean;
  memoryDb: boolean;
  ontology: boolean;
  gitHistory: boolean;
  /** Simulated R2 = object reachable without the note key (ciphertext only). */
  r2Mirror: boolean;
  keyDestroyed: boolean;
};

/** Absolute probe IO for tests (Promise only at this host edge). */
async function memoryContentRecoverableFromStoresImpl(opts: {
  vaultRoot: string;
  path: string;
  needle: string;
}): Promise<MemoryRecoverableProbe> {
  const { createRequire } = await import("node:module");
  const { readFile } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const { resolveMemoryDatabasePath } = await import("../db/memory-db.js");
  const { resolveOntologyDatabasePath } = await import("../ontology/ontology-db.js");
  const { noteKeyExists, extractNoteIdFromEnvelope, isEncryptedVaultEnvelope } =
    await import("../crypto/shred.js");

  let vaultHit = false;
  let rawOnDisk = "";
  try {
    const body = await readVaultTextFile(opts.vaultRoot, opts.path);
    vaultHit = body.includes(opts.needle);
  } catch {
    /* missing or key destroyed */
  }
  try {
    rawOnDisk = await readFile(resolveVaultPath(opts.vaultRoot, opts.path), "utf8");
    if (rawOnDisk.includes(opts.needle)) vaultHit = true;
  } catch {
    /* deleted from working tree */
  }

  let noteId: string | undefined;
  if (rawOnDisk && isEncryptedVaultEnvelope(rawOnDisk)) {
    noteId = extractNoteIdFromEnvelope(rawOnDisk);
  }
  const mapped = await lookupPathMapByPath(opts.vaultRoot, opts.path);
  noteId = noteId ?? mapped?.noteId;
  const keyDestroyed = noteId ? !(await noteKeyExists(opts.vaultRoot, noteId)) : true;

  let memoryDbHit = false;
  try {
    const initSqlJs = (await import("sql.js")).default;
    const require = createRequire(import.meta.url);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const absDb = resolveMemoryDatabasePath(opts.vaultRoot);
    const buf = await readFile(absDb);
    const db = new SQL.Database(buf);
    try {
      const rows = db.exec(
        `SELECT text FROM vault_chunk WHERE document_path = '${opts.path.replace(/'/g, "''")}'`
      );
      const texts = (rows[0]?.values ?? []).map((v) => String(v[0] ?? ""));
      memoryDbHit = texts.some((t) => t.includes(opts.needle));
      const docs = db.exec(
        `SELECT path FROM vault_document WHERE path = '${opts.path.replace(/'/g, "''")}'`
      );
      if ((docs[0]?.values?.length ?? 0) > 0 && !memoryDbHit) {
        memoryDbHit = true;
      }
    } finally {
      db.close();
    }
  } catch {
    /* no memory.db */
  }

  let ontologyHit = false;
  try {
    const initSqlJs = (await import("sql.js")).default;
    const require = createRequire(import.meta.url);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const absOnt = resolveOntologyDatabasePath(opts.vaultRoot);
    const buf = await readFile(absOnt);
    const db = new SQL.Database(buf);
    try {
      for (const table of ["matters", "clients", "attorneys", "documents", "dynamic_records"]) {
        try {
          const rows = db.exec(
            `SELECT COUNT(*) FROM ${table} WHERE vault_note_path = '${opts.path.replace(/'/g, "''")}'`
          );
          const n = Number(rows[0]?.values?.[0]?.[0] ?? 0);
          if (n > 0) ontologyHit = true;
        } catch {
          /* table may not exist */
        }
      }
    } finally {
      db.close();
    }
  } catch {
    /* no ontology.db */
  }

  let gitHistoryHit = false;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", opts.vaultRoot, "log", "-p", "--all", "-S", opts.needle, "--", opts.path],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    gitHistoryHit = stdout.includes(opts.needle);
  } catch {
    /* not a git vault */
  }

  let r2MirrorHit = false;
  try {
    const { stdout: showOut } = await execFileAsync(
      "git",
      ["-C", opts.vaultRoot, "log", "--all", "--pretty=format:", "--name-only", "--", opts.path],
      { maxBuffer: 4 * 1024 * 1024 }
    );
    if (showOut.trim()) {
      const { stdout: blob } = await execFileAsync(
        "git",
        ["-C", opts.vaultRoot, "log", "-p", "--all", "--", opts.path],
        { maxBuffer: 8 * 1024 * 1024 }
      );
      r2MirrorHit = blob.includes(opts.needle);
    }
  } catch {
    /* not a git vault */
  }

  return {
    vault: vaultHit,
    memoryDb: memoryDbHit,
    ontology: ontologyHit,
    gitHistory: gitHistoryHit,
    r2Mirror: r2MirrorHit,
    keyDestroyed,
  };
}

/** Effect primary for residual-plaintext probes (tests). */
export function memoryContentRecoverableFromStoresEffect(opts: {
  vaultRoot: string;
  path: string;
  needle: string;
}): Effect.Effect<MemoryRecoverableProbe> {
  return Effect.promise(() => memoryContentRecoverableFromStoresImpl(opts));
}

/** Promise façade for test probes. */
export async function memoryContentRecoverableFromStores(opts: {
  vaultRoot: string;
  path: string;
  needle: string;
}): Promise<MemoryRecoverableProbe> {
  return Effect.runPromise(memoryContentRecoverableFromStoresEffect(opts));
}
