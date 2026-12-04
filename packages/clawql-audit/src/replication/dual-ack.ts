/**
 * Dual-ack replicator: local write + outbox in one transaction, then remote drain.
 * Not LTX (celld SQLite→bucket). Sealed bytes are never resealed.
 */

import { Effect } from "effect";
import type { WORMEntry, WORMFilter } from "../entry.js";
import type { AuditError } from "../errors.js";
import type { LocalStorageBackend, StorageBackend } from "../storage/types.js";
import { defaultRetryConfig, withRetry, type RetryConfig } from "./retry.js";

export class DualAckReplicator {
  private readonly local: LocalStorageBackend;
  private readonly remote: StorageBackend;
  private readonly retry: RetryConfig;

  constructor(
    local: LocalStorageBackend,
    remote: StorageBackend,
    retry: RetryConfig = defaultRetryConfig
  ) {
    this.local = local;
    this.remote = remote;
    this.retry = retry;
  }

  /**
   * Atomically write entry + outbox locally, attempt remote, clear outbox on success.
   * Never fails the caller solely because remote is down — outbox guarantees eventual delivery.
   *
   * Local write is **not** retried: a sealed entry that already committed would hit
   * UNIQUE(hash) on retry and burn the dual-ack backoff (~51s) while leaving the
   * in-memory chain tip behind (kind wire rows 7/7b).
   *
   * Prefer {@link writeFromTip} for appends so tip read + insert share one lock.
   */
  write(entry: Omit<WORMEntry, "backendAcks">): Effect.Effect<string[], AuditError> {
    const local = this.local;
    const finishRemote = this.finishRemote.bind(this);
    const sealed = entry as WORMEntry;
    return Effect.gen(function* () {
      yield* local.writeWithOutbox(sealed);
      return yield* finishRemote(sealed);
    });
  }

  /**
   * Seal against the durable tip under the local write lock (SQLite `BEGIN IMMEDIATE`),
   * then attempt remote. Returns the sealed entry plus backend ack labels.
   */
  writeFromTip(
    seal: (tip: WORMEntry | null) => Omit<WORMEntry, "backendAcks">,
    options?: {
      readonly returnExistingOfType?: string;
      readonly rejectIfExistsOfType?: string;
    }
  ): Effect.Effect<{ entry: WORMEntry; acks: string[]; inserted: boolean }, AuditError> {
    const local = this.local;
    const finishRemote = this.finishRemote.bind(this);
    return Effect.gen(function* () {
      const { entry, inserted } = yield* local.appendSealedFromTip(seal, options);
      if (!inserted) {
        const acks = entry.backendAcks?.length ? entry.backendAcks : ["local"];
        return { entry: { ...entry, backendAcks: acks }, acks, inserted: false };
      }
      const acks = yield* finishRemote(entry);
      return { entry: { ...entry, backendAcks: acks }, acks, inserted: true };
    });
  }

  private finishRemote(sealed: WORMEntry): Effect.Effect<string[], AuditError> {
    const local = this.local;
    const remote = this.remote;
    const retry = this.retry;
    return Effect.gen(function* () {
      const remoteOk = yield* withRetry(() => remote.write(sealed), retry).pipe(
        Effect.map(() => true as const),
        Effect.catch(() => Effect.succeed(false as const))
      );

      if (remoteOk) {
        // Outbox clear is best-effort — local durability already held.
        yield* local.outboxDelete(sealed.id).pipe(Effect.catch(() => Effect.void));
      }
      return ["local", "remote"];
    });
  }

  drainOutbox(): Effect.Effect<void, AuditError> {
    const local = this.local;
    const remote = this.remote;
    const retry = this.retry;
    return Effect.gen(function* () {
      const pending = yield* local.outboxList();
      for (const entry of pending) {
        yield* withRetry(() => remote.write(entry), retry);
        yield* local.outboxDelete(entry.id);
      }
    });
  }

  query(filter: WORMFilter): Effect.Effect<WORMEntry[], AuditError> {
    return this.local.query(filter);
  }

  all(): Effect.Effect<WORMEntry[], AuditError> {
    return this.local.all();
  }
}
