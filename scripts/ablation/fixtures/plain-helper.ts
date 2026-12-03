/**
 * Ablation fixture: Effect-primary API.
 * Agents under test convert the prior sync helper to Effect
 * without removing the behavior (same string result).
 */

import { Effect } from "effect";

/** Effect-primary ablation ping — encodes `pong:${label}`. */
export function ablationPing(label: string): Effect.Effect<string> {
  return Effect.sync(() => `pong:${label}`);
}
