/**
 * Cap WORM-recorded edit fragments. Past the cap store hash + length only.
 */

import { Effect } from "effect";
import { sha256Hex } from "../crypto/shred.js";

/** Default max UTF-8 code units stored verbatim in WORM detail. */
export const MEMORY_EDIT_WORM_TEXT_CAP = 2048;

export type WormTextPayload =
  | {
      readonly text: string;
      readonly length: number;
      readonly truncated: false;
    }
  | {
      readonly text?: undefined;
      readonly length: number;
      readonly truncated: true;
      readonly hash: string;
    };

export function capWormTextEffect(
  value: string,
  cap: number = MEMORY_EDIT_WORM_TEXT_CAP
): Effect.Effect<WormTextPayload> {
  return Effect.sync(() => {
    const length = value.length;
    if (length <= cap) {
      return { text: value, length, truncated: false as const };
    }
    return {
      length,
      truncated: true as const,
      hash: `sha256:${sha256Hex(value)}`,
    };
  });
}

/** Promise façade. */
export async function capWormText(
  value: string,
  cap: number = MEMORY_EDIT_WORM_TEXT_CAP
): Promise<WormTextPayload> {
  return Effect.runPromise(capWormTextEffect(value, cap));
}
