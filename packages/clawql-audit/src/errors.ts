import { Data } from "effect";

export class AuditError extends Data.TaggedError("AuditError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

/** In-memory tip does not match the next durable chain index. */
export class ChainGap extends Data.TaggedError("ChainGap")<{
  readonly expected: number;
  readonly got: number;
}> {}
