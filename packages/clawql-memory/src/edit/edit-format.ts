/**
 * Presentation-format selection for `memory_edit`.
 *
 * `clientInfo` is self-reported — use it **only** to pick how the tool is
 * presented. Never for authorization or scope.
 *
 * This PR ships string_replace only. apply_patch is the follow-up format.
 */

import { Effect } from "effect";

export type MemoryEditFormat = "string_replace" | "apply_patch";

export type ClientInfoLike = {
  readonly name?: string;
  readonly version?: string;
};

/**
 * Resolve which edit schema to advertise.
 * Until apply-patch ships, always returns `string_replace` (safe default).
 * GPT-family detection is reserved for the follow-up PR.
 */
export function resolveMemoryEditFormatEffect(
  _clientInfo?: ClientInfoLike | null
): Effect.Effect<MemoryEditFormat> {
  return Effect.succeed("string_replace" as const);
}

/** Promise façade. */
export async function resolveMemoryEditFormat(
  clientInfo?: ClientInfoLike | null
): Promise<MemoryEditFormat> {
  return Effect.runPromise(resolveMemoryEditFormatEffect(clientInfo));
}
