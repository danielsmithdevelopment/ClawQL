import type { Effect } from "effect";
import type { WORMEntry, WORMFilter } from "../entry.js";
import type { AuditError } from "../errors.js";
import type { MerkleRoot } from "../merkle.js";

/** Remote-capable backend (S3 write-primary; query may fail). */
export type StorageBackend = {
  /**
   * True for a store reached over the network. Appends then return once the entry is saved
   * locally, and the outbox delivers it, so a slow or unreachable store does not hold them up.
   * `waitForRemote` on the trail keeps appends waiting.
   */
  readonly deliverInBackground?: boolean;
  readonly write: (entry: WORMEntry) => Effect.Effect<void, AuditError>;
  readonly query: (filter: WORMFilter) => Effect.Effect<WORMEntry[], AuditError>;
  readonly all: () => Effect.Effect<WORMEntry[], AuditError>;
  readonly latestEntry: () => Effect.Effect<WORMEntry | null, AuditError>;
};

/**
 * Options for {@link LocalStorageBackend.appendSealedFromTip}.
 * `returnExistingOfType` (U1): under the write lock, if an entry of that type
 * already exists, return the earliest one instead of inserting (idempotent boot).
 * `rejectIfExistsOfType` (P1 repair marker): under the write lock, if an entry of
 * that type already exists, fail with AuditError (at most one).
 */
export type AppendSealedFromTipOptions = {
  readonly returnExistingOfType?: string;
  readonly rejectIfExistsOfType?: string;
};

export type AppendSealedFromTipResult = {
  readonly entry: WORMEntry;
  /** False when `returnExistingOfType` found an existing row (no insert). */
  readonly inserted: boolean;
};

export type OutboxStats = { readonly waiting: number; readonly oldestAt: string | null };

/**
 * Local backend: authoritative reads + outbox for dual-ack replication.
 * `writeWithOutbox` must be atomic (same SQLite/Postgres transaction when applicable).
 *
 * `appendSealedFromTip` reads the tip and inserts under one write lock so
 * cross-process appenders (MCP + CLI + inference on one SQLite file) cannot
 * mint the same `chain_index`. SQLite uses `BEGIN IMMEDIATE`.
 */
export type LocalStorageBackend = StorageBackend & {
  readonly writeWithOutbox: (entry: WORMEntry) => Effect.Effect<void, AuditError>;
  /**
   * Seal against the durable tip and write entry+outbox atomically.
   * `seal` must be synchronous (no await) — called while the write lock is held.
   */
  readonly appendSealedFromTip: (
    seal: (tip: WORMEntry | null) => Omit<WORMEntry, "backendAcks">,
    options?: AppendSealedFromTipOptions
  ) => Effect.Effect<AppendSealedFromTipResult, AuditError>;
  /** Oldest first. With `limit`, at most that many, so a long backlog is not loaded at once. */
  /** Oldest first. `skip` leaves out that many of the oldest. */
  readonly outboxList: (limit?: number, skip?: number) => Effect.Effect<WORMEntry[], AuditError>;
  /** How many entries still wait for the remote copy, and since when the oldest one does. */
  readonly outboxStats: () => Effect.Effect<OutboxStats, AuditError>;
  readonly outboxDelete: (id: string) => Effect.Effect<void, AuditError>;
  readonly storeMerkleRoot: (root: MerkleRoot) => Effect.Effect<void, AuditError>;
  readonly listMerkleRoots: () => Effect.Effect<MerkleRoot[], AuditError>;
  /** Entries at or after `chainIndex`, oldest first. */
  readonly entriesFrom: (chainIndex: number) => Effect.Effect<WORMEntry[], AuditError>;
  /** Whether a company already has entries encrypted with its key. */
  readonly hasEncryptedEntriesFor: (orgId: string) => Effect.Effect<boolean, AuditError>;
};
