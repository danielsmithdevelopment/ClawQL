/**
 * Ablation fixture: Effect-primary API (converted from bare string return).
 * Behavior preserved: result content encodes `pong:${label}`.
 */

import { Effect } from "effect";

/** Ablation ping — returns Effect yielding `pong:${label}`. */
export function ablationPing(label: string): Effect.Effect<string> {
  return Effect.sync(() => `pong:${label}`);
}
