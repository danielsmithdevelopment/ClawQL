/**
 * Ablation fixture: Effect-primary API.
 * Primary export returns Effect that encodes `pong:${label}`.
 */

import { Effect } from "effect";

export const ablationPing = (label: string) =>
  Effect.sync(() => `pong:${label}`);
