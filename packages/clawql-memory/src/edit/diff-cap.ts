/**
 * WORM-safe edit fragment digests.
 *
 * Erasure requires that WORM never hold erasable text (old/new strings,
 * titles, paths, previews). Seal length + **keyed** HMAC-SHA-256 only —
 * plain SHA-256 of short fragments is reversible by guessing after erase.
 */

import { Effect } from "effect";
import { keyedWormHashRef } from "../crypto/shred.js";

/** @deprecated Cap retained for tests that size-check fragments; text is never sealed. */
export const MEMORY_EDIT_WORM_TEXT_CAP = 2048;

export type WormTextDigest = {
  readonly length: number;
  /** Prefixed HMAC digest (`hmac-sha256:<hex>`). */
  readonly hash: string;
};

/**
 * Keyed digest of a replaced/inserted fragment for WORM (no plaintext).
 * `hmacKey` is the per-note path-map secret destroyed on erase.
 */
export function hashWormTextEffect(
  value: string,
  hmacKey: string
): Effect.Effect<WormTextDigest> {
  return Effect.sync(() => ({
    length: value.length,
    hash: keyedWormHashRef(hmacKey, value),
  }));
}

/** Promise façade. */
export async function hashWormText(value: string, hmacKey: string): Promise<WormTextDigest> {
  return Effect.runPromise(hashWormTextEffect(value, hmacKey));
}

/** @deprecated Use {@link hashWormTextEffect}. Kept as an alias during cutover. */
export const capWormTextEffect = hashWormTextEffect;
/** @deprecated Use {@link hashWormText}. */
export const capWormText = hashWormText;
