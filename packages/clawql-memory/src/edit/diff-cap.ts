/**
 * WORM-safe edit fragment digests.
 *
 * Erasure requires that WORM never hold erasable text (old/new strings,
 * titles, paths, previews). Always seal length + content hash — never `text`.
 */

import { Effect } from "effect";
import { sha256Hex } from "../crypto/shred.js";

/** @deprecated Cap retained for tests that size-check fragments; text is never sealed. */
export const MEMORY_EDIT_WORM_TEXT_CAP = 2048;

export type WormTextDigest = {
  readonly length: number;
  readonly hash: string;
};

/** Hash a replaced/inserted fragment for WORM (no plaintext). */
export function hashWormTextEffect(value: string): Effect.Effect<WormTextDigest> {
  return Effect.sync(() => ({
    length: value.length,
    hash: `sha256:${sha256Hex(value)}`,
  }));
}

/** Promise façade. */
export async function hashWormText(value: string): Promise<WormTextDigest> {
  return Effect.runPromise(hashWormTextEffect(value));
}

/** @deprecated Use {@link hashWormTextEffect}. Kept as an alias during cutover. */
export const capWormTextEffect = hashWormTextEffect;
/** @deprecated Use {@link hashWormText}. */
export const capWormText = hashWormText;
