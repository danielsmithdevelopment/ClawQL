/**
 * Ablation fixture: Effect-primary API.
 * Given label L, result content encodes `pong:${L}`.
 */

import { Effect } from "effect";

/** Fixture - Effect-primary ping */
export function ablationPing(label: string): Effect.Effect<string> {
  return Effect.sync(() => `pong:${label}`);
}
