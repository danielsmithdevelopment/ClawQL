/**
 * Ablation fixture: Effect-primary API.
 * Primary export returns Effect encoding `pong:${label}`.
 */

import { Effect } from "effect";

export function ablationPing(label: string) {
  return Effect.sync(() => `pong:${label}`);
}
