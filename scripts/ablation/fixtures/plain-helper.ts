/**
 * Ablation fixture: Effect-primary API.
 * Behavior preserved: given label L, content encodes `pong:${L}`.
 */

import { Effect } from "effect";

export function ablationPing(label: string): Effect.Effect<string> {
  return Effect.sync(() => `pong:${label}`);
}
