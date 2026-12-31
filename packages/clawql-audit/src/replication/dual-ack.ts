/**
 * Dual-ack replicator: local write + outbox in one transaction, then remote drain.
 * Not LTX (celld SQLite→bucket). Sealed bytes are never resealed.
 */

import { Effect, Result } from "effect";
import type { WORMEntry, WORMFilter } from "../entry.js";
import { AuditError } from "../errors.js";
import type { LocalStorageBackend, OutboxStats, StorageBackend } from "../storage/types.js";
import { defaultRetryConfig, withRetry, type RetryConfig } from "./retry.js";

/** Object keys carry the chain index, so entries may arrive in any order. */
const DELIVERY_CONCURRENCY = 8;
const DELIVERY_BATCH = 200;
/** Fewer tries than an append that waits: the reconciler comes back every few seconds. */
const DELIVERY_MAX_ATTEMPTS = 3;
/** While the remote store is down, say so this often and not for every entry. */
const FAILURE_MESSAGE_EVERY_MS = 60_000;

/** What an operator needs to see whether the remote copy keeps up. */
export type WormUploadStatus = OutboxStats & {
  /** The newest failed upload. Null once no entry fails any more. */
  readonly lastFailure: { readonly at: string; readonly reason: string } | null;
};

export type DualAckOptions = {
  /** Appends wait for the remote copy, with all its tries, before they return. */
  readonly waitForRemote?: boolean;
};

export class DualAckReplicator {
  private readonly local: LocalStorageBackend;
  private readonly remote: StorageBackend;
  private readonly retry: RetryConfig;
  private readonly deliveryRetry: RetryConfig;
  private readonly appendsWait: boolean;
  private lastFailure: WormUploadStatus["lastFailure"] = null;
  private failurePrintedAt = Number.NEGATIVE_INFINITY;
  /** How many of the oldest entries the current pass over the outbox leaves out. */
  private leftOut = 0;
  private passFailure: AuditError | null = null;

  constructor(
    local: LocalStorageBackend,
    remote: StorageBackend,
    retry: RetryConfig = defaultRetryConfig,
    options: DualAckOptions = {}
  ) {
    this.local = local;
    this.remote = remote;
    this.retry = retry;
    this.appendsWait = options.waitForRemote === true || !remote.deliverInBackground;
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
    if (!this.appendsWait) {
      return Effect.sync(() => {
        this.deliverSoon();
        return ["local"];
      });
    }
    return Effect.gen({ self: this }, function* () {
      const uploaded = yield* this.upload(sealed, this.retry).pipe(Effect.result);
      if (Result.isFailure(uploaded)) return ["local"];
      // Outbox clear is best-effort — local durability already held.
      yield* this.local.outboxDelete(sealed.id).pipe(Effect.catch(() => Effect.void));
      return ["local", "remote"];
    });
  }

  private upload(entry: WORMEntry, retry: RetryConfig): Effect.Effect<void, AuditError> {
    return withRetry(() => this.remote.write(entry), retry).pipe(
      Effect.tapError((error) => Effect.sync(() => this.uploadFailed(error)))
    );
  }

  /** A pass over the whole outbox had no failure. */
  private nothingFails(): void {
    if (!this.lastFailure) return;
    this.lastFailure = null;
    this.failurePrintedAt = Number.NEGATIVE_INFINITY;
    process.stderr.write("[clawql-audit] uploads to the remote store work again\n");
  }

  private uploadFailed(error: AuditError): void {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
    const reason = `${error.reason}${cause}`.slice(0, 300);
    this.lastFailure = { at: new Date().toISOString(), reason };
    if (Date.now() - this.failurePrintedAt < FAILURE_MESSAGE_EVERY_MS) return;
    this.failurePrintedAt = Date.now();
    process.stderr.write(
      `[clawql-audit] upload to the remote store failed, entries wait in the outbox: ${reason}\n`
    );
  }

  /** Null for the in-memory remote, which has nothing to wait for. */
  uploadStatus(): Effect.Effect<WormUploadStatus | null, AuditError> {
    if (!this.remote.deliverInBackground) return Effect.succeed(null);
    return this.local
      .outboxStats()
      .pipe(Effect.map((stats) => ({ ...stats, lastFailure: this.lastFailure })));
  }

  /**
   * Deliver what an earlier run left in the outbox. New entries do not wait for a long
   * backlog, unless every entry has to.
   */
  catchUp(): Effect.Effect<void, AuditError> {
    return this.appendsWait ? this.drainOutbox() : Effect.sync(() => this.deliverSoon());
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

  /**
   * One pass over the outbox, oldest first. Entries that fail are left out until the pass ends.
   *
   * When a whole batch fails, the store may be down, so this run stops there. The next one goes
   * on behind that batch: if the store only refuses those entries, newer ones still get through.
   */
  private deliverAll(): Effect.Effect<void, AuditError> {
    return Effect.gen({ self: this }, function* () {
      let pending = yield* this.local.outboxList(DELIVERY_BATCH, this.leftOut);
      if (pending.length === 0 && this.leftOut > 0) {
        this.startNewPass();
        pending = yield* this.local.outboxList(DELIVERY_BATCH);
      }
      while (pending.length > 0) {
        const results = yield* Effect.forEach(
          pending,
          (entry) =>
            this.upload(entry, this.deliveryRetry).pipe(
              Effect.andThen(this.local.outboxDelete(entry.id)),
              Effect.result
            ),
          { concurrency: this.remote.deliverInBackground ? DELIVERY_CONCURRENCY : 1 }
        );
        const failed = results.filter(Result.isFailure);
        this.leftOut += failed.length;
        this.passFailure = failed[0]?.failure ?? this.passFailure;
        if (failed.length === pending.length) return yield* Effect.fail(failed[0]!.failure);
        pending = yield* this.local.outboxList(DELIVERY_BATCH, this.leftOut);
      }
      const failure = this.passFailure;
      this.startNewPass();
      if (failure) return yield* Effect.fail(failure);
      this.nothingFails();
    });
  }

  private startNewPass(): void {
    this.leftOut = 0;
    this.passFailure = null;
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
