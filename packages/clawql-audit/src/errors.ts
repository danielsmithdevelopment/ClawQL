import { Data } from "effect";

export class AuditError extends Data.TaggedError("AuditError")<{
  readonly reason: string;
  readonly cause?: unknown;
  /**
   * When `false`, the durable write already landed under a stale in-memory tip.
   * Callers must not retry the same append (a retry would insert a second entry).
   * Omit / `true` means a normal failure that may be retried.
   */
  readonly retryable?: boolean;
}> {
  /** TaggedError leaves `message` empty; boot logs and `String(err)` read `message`. */
  override get message(): string {
    return this.reason;
  }
}

/** In-memory tip does not match the next durable chain index. */
export class ChainGap extends Data.TaggedError("ChainGap")<{
  readonly expected: number;
  readonly got: number;
}> {}
