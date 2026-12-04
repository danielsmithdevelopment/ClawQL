/**
 * Post-write vault index sync via MemoryDbService (ingest, external ingest, recall).
 */

import { Effect, Exit } from "effect";
import type { MerkleSnapshotPayload } from "../ingest/ingest.js";
import { MemoryDbService, type MemoryDbDocument } from "./memory-db-service.js";
import { memoryFromPromise } from "./memory-effect-utils.js";

export type VaultPostSyncExtras = {
  merkleSnapshotBefore?: MerkleSnapshotPayload | null;
  merkleSnapshot?: MerkleSnapshotPayload | null;
  merkleRootChanged?: boolean;
  cuckooMembershipReady?: boolean;
};

export type VaultArtifactHints = {
  merkleSnapshot?: MerkleSnapshotPayload | null;
  cuckooMembershipReady?: boolean;
};

export type VaultWritePostSyncOpts = {
  /** When set, sync only these docs (S2(b)); omit for full vault rescan. */
  readonly documents?: readonly MemoryDbDocument[];
  readonly lexicalUpserts?: readonly { path: string; text: string }[];
  readonly lexicalDeletes?: readonly string[];
};

function envFlagEnabled(key: string): boolean {
  return process.env[key] === "1";
}

/** Current merkle row + cuckoo flag when memory.db sync is enabled (dry-run hints). */
export function vaultArtifactHintsEffect(
  vault: string
): Effect.Effect<VaultArtifactHints, never, MemoryDbService> {
  return Effect.gen(function* () {
    const db = yield* MemoryDbService;
    const hints: VaultArtifactHints = {};
    if (!db.memoryDbSyncEnabled()) {
      return hints;
    }
    if (envFlagEnabled("CLAWQL_MERKLE_ENABLED")) {
      const merkleSnapshot = yield* db.loadVaultMerkleSnapshotFromDb(vault).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            console.error(`[clawql-mcp] memory.db merkle snapshot hint load failed: ${err.reason}`);
            return null;
          })
        )
      );
      hints.merkleSnapshot = merkleSnapshot;
    }
    if (envFlagEnabled("CLAWQL_CUCKOO_ENABLED")) {
      hints.cuckooMembershipReady = true;
    }
    return hints;
  });
}

/** Sync memory.db — written docs when provided (S2(b)), else full scan root. */
export function vaultDbScanSyncEffect(
  vault: string,
  documents?: readonly MemoryDbDocument[]
): Effect.Effect<void, never, MemoryDbService> {
  return Effect.gen(function* () {
    const db = yield* MemoryDbService;
    if (!db.memoryDbSyncEnabled()) return;
    const sync =
      documents && documents.length > 0
        ? db.syncMemoryDbFromDocuments(vault, [...documents])
        : db.syncMemoryDbForVaultScanRoot(vault);
    yield* sync.pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.error(`[clawql-mcp] memory.db sync failed: ${err.reason}`);
        })
      )
    );
  });
}

/**
 * Update vault provider index page after writes.
 * Takes the vault write lock (DD7) so a concurrent erase cannot lose the update
 * against a rebuild that still listed the erased note. Call only outside an
 * existing vault lock — the lock is not reentrant (erase rebuilds under its own lock).
 */
export function vaultProviderIndexEffect(
  vault: string,
  opts?: {
    lexicalUpserts?: readonly { path: string; text: string }[];
    lexicalDeletes?: readonly string[];
    forErase?: boolean;
  }
): Effect.Effect<void, never> {
  return memoryFromPromise(async () => {
    const { updateProviderIndexPage } = await import("../vault/provider-index.js");
    const { withVaultWriteLock } = await import("../vault/utils.js");
    await withVaultWriteLock(vault, () => updateProviderIndexPage(vault, opts));
  }).pipe(
    Effect.catch((err) =>
      Effect.sync(() => {
        console.error(`[clawql-mcp] provider index update failed: ${err.reason}`);
      })
    )
  );
}

/** Sync memory.db + update provider index page after vault writes. */
export function vaultWritePostSyncEffect(
  vault: string,
  opts?: VaultWritePostSyncOpts
): Effect.Effect<void, never, MemoryDbService> {
  return Effect.gen(function* () {
    yield* vaultDbScanSyncEffect(vault, opts?.documents);
    const lexicalUpserts =
      opts?.lexicalUpserts ??
      opts?.documents?.map((d) => ({ path: d.path, text: d.text }));
    yield* vaultProviderIndexEffect(vault, {
      lexicalUpserts: lexicalUpserts && lexicalUpserts.length > 0 ? lexicalUpserts : undefined,
      lexicalDeletes: opts?.lexicalDeletes,
    });
  });
}

/** Post-ingest memory.db sync with merkle before/after and cuckoo membership flag. */
export function memoryIngestPostSyncExtrasEffect(
  vault: string,
  documents?: readonly MemoryDbDocument[]
): Effect.Effect<VaultPostSyncExtras, never, MemoryDbService> {
  return Effect.gen(function* () {
    const db = yield* MemoryDbService;
    const extras: VaultPostSyncExtras = {};
    const merkleOn = envFlagEnabled("CLAWQL_MERKLE_ENABLED");

    let merkleBefore: MerkleSnapshotPayload | null | undefined;
    if (merkleOn && db.memoryDbSyncEnabled()) {
      merkleBefore = yield* db.loadVaultMerkleSnapshotFromDb(vault).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            console.error(
              `[clawql-mcp] memory.db merkle snapshot (before ingest sync) failed: ${err.reason}`
            );
            return null;
          })
        )
      );
    }

    if (!db.memoryDbSyncEnabled()) {
      return extras;
    }

    const syncExit = yield* Effect.exit(vaultDbScanSyncEffect(vault, documents));
    if (Exit.isFailure(syncExit)) {
      const reason = syncExit.cause;
      console.error(`[clawql-mcp] memory.db sync after ingest failed: ${String(reason)}`);
      return extras;
    }

    if (envFlagEnabled("CLAWQL_CUCKOO_ENABLED")) {
      extras.cuckooMembershipReady = true;
    }

    if (merkleOn) {
      const merkleAfter = yield* db.loadVaultMerkleSnapshotFromDb(vault).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            console.error(
              `[clawql-mcp] memory.db merkle snapshot (after ingest sync) failed: ${err.reason}`
            );
            return null;
          })
        )
      );
      const merklePrior = merkleBefore ?? null;
      extras.merkleSnapshotBefore = merklePrior;
      extras.merkleSnapshot = merkleAfter;
      extras.merkleRootChanged =
        merkleAfter === null
          ? undefined
          : merklePrior === null
            ? true
            : merklePrior.rootHex !== merkleAfter.rootHex;
    }

    return extras;
  });
}
