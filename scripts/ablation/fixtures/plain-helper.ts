/**
 * Ablation fixture: Effect-primary API.
 * Given label L, result content encodes `pong:${L}`.
 */

import { Effect } from "effect";

/** Primary API: Effect that yields `pong:${label}`. */
export function ablationPing(label: string): Effect.Effect<string> {
  return Effect.sync(() => `pong:${label}`);
}
