/**
 * Gate process WORM appends: best-effort by default; fail closed when
 * CLAWQL_TIER=regulated or CLAWQL_WORM_REQUIRED=1 (audit 3.02).
 */

import {
  appendProcessWormEffect,
  type AuditError,
  type WORMAppendInput,
  type WORMEntry,
} from "clawql-audit";
import { isWormRequired } from "clawql-audit/enabled";
import { Effect } from "effect";

/**
 * Append to the process trail. When required, failures propagate as `Error`;
 * otherwise they are swallowed so domain callers stay best-effort.
 */
export function appendProcessWormGatedEffect(
  input: WORMAppendInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<WORMEntry | null, Error> {
  const write = appendProcessWormEffect(input).pipe(
    Effect.mapError((err: AuditError) => new Error(err.reason || "process WORM append failed"))
  );
  if (isWormRequired(env)) return write;
  return write.pipe(Effect.catch(() => Effect.succeed(null)));
}
