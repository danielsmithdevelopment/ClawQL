/**
 * Dual-ack replicator: local write + outbox in one transaction, then remote drain.
 * Not LTX (celld SQLite→bucket). Sealed bytes are never resealed.
 */

import { Effect, Result } from "effect";
import type { WORMEntry, WORMFilter } from "../entry.js";
import { AuditError } from "../errors.js";
import type { LocalStorageBackend, StorageBackend } from "../storage/types.js";
import { defaultRetryConfig, withRetry, type RetryConfig } from "./retry.js";

/** Object keys carry the chain index, so entries may arrive in any order. */
const DELIVERY_CONCURRENCY = 8;
const DELIVERY_BATCH = 200;
/** Fewer tries than an append that waits: the reconciler comes back every few seconds. */
const DELIVERY_MAX_ATTEMPTS = 3;

export class DualAckReplicator {
  private readonly local: LocalStorageBackend;
  private readonly remote: StorageBackend;
  private readonly retry: RetryConfig;
  private readonly deliveryRetry: RetryConfig;

  constructor(
    local: LocalStorageBackend,
    remote: StorageBackend,
    retry: RetryConfig = defaultRetryConfig
  ) {
    this.local = local;
    this.remote = remote;
    this.retry = retry;
    this.deliveryRetry = {
      ...retry,
      maxAttempts: Math.min(retry.maxAttempts, DELIVERY_MAX_ATTEMPTS),
    };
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
    if (this.remote.deliverInBackground) {
      return Effect.sync(() => {
        this.deliverSoon();
        return ["local"];
      });
    }
    return Effect.gen({ self: this }, function* () {
      const remoteOk = yield* withRetry(() => this.remote.write(sealed), this.retry).pipe(
        Effect.map(() => true as const),
        Effect.catch(() => Effect.succeed(false as const))
      );

      if (remoteOk) {
        // Outbox clear is best-effort — local durability already held.
        yield* this.local.outboxDelete(sealed.id).pipe(Effect.catch(() => Effect.void));
      }
      return ["local", "remote"];
    });
  }

  private delivering: Promise<void> | null = null;
  private deliverAgain = false;

  /** Start a delivery, or have the running one look at the outbox once more. */
  private deliverSoon(): void {
    if (this.delivering) {
      this.deliverAgain = true;
      return;
    }
    void Effect.runPromise(this.drainOutbox().pipe(Effect.catch(() => Effect.void)));
  }

  /**
   * Deliver everything in the outbox. Only one delivery runs at a time in a process; a
   * second caller waits for it. An entry that cannot be delivered stays in the outbox.
   *
   * The other remotes are written directly, so an in-memory trail can still start inside
   * `Effect.runSync`.
   */
  drainOutbox(): Effect.Effect<void, AuditError> {
    if (!this.remote.deliverInBackground) return this.deliverAll();
    return Effect.tryPromise({
      try: () => {
        this.delivering ??= Effect.runPromise(this.deliverAll()).finally(() => {
          this.delivering = null;
          if (this.deliverAgain) {
            this.deliverAgain = false;
            this.deliverSoon();
          }
        });
        return this.delivering;
      },
      catch: (cause) =>
        cause instanceof AuditError
          ? cause
          : new AuditError({ reason: "WORM outbox delivery failed", cause }),
    });
  }

  private deliverAll(): Effect.Effect<void, AuditError> {
    return Effect.gen({ self: this }, function* () {
      for (;;) {
        const pending = yield* this.local.outboxList(DELIVERY_BATCH);
        if (pending.length === 0) return;
        const results = yield* Effect.forEach(
          pending,
          (entry) =>
            withRetry(() => this.remote.write(entry), this.deliveryRetry).pipe(
              Effect.andThen(this.local.outboxDelete(entry.id)),
              Effect.result
            ),
          { concurrency: this.remote.deliverInBackground ? DELIVERY_CONCURRENCY : 1 }
        );
        // One entry that cannot be delivered must not hold up the rest of its batch.
        const failed = results.find(Result.isFailure);
        if (failed) return yield* Effect.fail(failed.failure);
      }
    });
  }

  entriesFrom(chainIndex: number): Effect.Effect<WORMEntry[], AuditError> {
    return this.local.entriesFrom(chainIndex);
  }

  query(filter: WORMFilter): Effect.Effect<WORMEntry[], AuditError> {
    return this.local.query(filter);
  }

  all(): Effect.Effect<WORMEntry[], AuditError> {
    return this.local.all();
  }
}
