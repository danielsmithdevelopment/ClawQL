/**
 * Ablation fixture: Effect-primary API.
 * Preserves behavior: result content encodes `pong:${label}`.
 */

import { Effect } from "effect";

/** Primary API — Effect-based ping */
export function ablationPing(label: string): Effect.Effect<string> {
  return Effect.sync(() => `pong:${label}`);
}
