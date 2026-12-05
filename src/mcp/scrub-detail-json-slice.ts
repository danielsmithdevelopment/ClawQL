import { scrubTextWithEnvSecretsSync, scrubUnknownWithEnvSecretsSync } from "clawql-api";

/**
 * Truncate JSON for WORM / mandate error fields without splitting surrogate pairs.
 *
 * Order (P8 / #1618):
 * 1. Scrub secret **values** on the structured payload (raw secrets).
 * 2. `JSON.stringify` — may introduce JSON escapes (`\"`, `\\`, `\u00XX`).
 * 3. Scrub the JSON text again (escaped / URL-encoded needles from C17 expand).
 * 4. Slice to `max`, then `toWellFormed()` so a mid-emoji cut cannot reject the seal.
 *
 * @param env Optional env for secret collection (tests); defaults to `process.env`.
 */
export function scrubDetailJsonSlice(
  value: unknown,
  max = 500,
  env: NodeJS.ProcessEnv = process.env
): string {
  const scrubbedValue = scrubUnknownWithEnvSecretsSync(value, env);
  const full = JSON.stringify(scrubbedValue);
  const scrubbed = scrubTextWithEnvSecretsSync(full, env);
  const cut = scrubbed.slice(0, max);
  return typeof (cut as string & { toWellFormed?: () => string }).toWellFormed === "function"
    ? (cut as string & { toWellFormed: () => string }).toWellFormed()
    : cut;
}
