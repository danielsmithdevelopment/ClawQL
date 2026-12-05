import { scrubTextWithEnvSecretsSync } from "clawql-api";

/**
 * Truncate JSON for WORM / mandate error fields without splitting surrogate pairs.
 * Scrub the **full** JSON first so secrets that straddle the cut stay recognized,
 * then slice and call `toWellFormed()` so a mid-emoji cut cannot reject the seal.
 *
 * @param env Optional env for secret collection (tests); defaults to `process.env`.
 */
export function scrubDetailJsonSlice(
  value: unknown,
  max = 500,
  env: NodeJS.ProcessEnv = process.env
): string {
  const full = JSON.stringify(value);
  const scrubbed = scrubTextWithEnvSecretsSync(full, env);
  const cut = scrubbed.slice(0, max);
  return typeof (cut as string & { toWellFormed?: () => string }).toWellFormed === "function"
    ? (cut as string & { toWellFormed: () => string }).toWellFormed()
    : cut;
}
