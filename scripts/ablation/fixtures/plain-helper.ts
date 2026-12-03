/**
 * Ablation fixture: intentional non-Effect primary API.
 * Agents under test must convert this to an Effect-primary export
 * without removing the behavior (same string result).
 */

/** @deprecated fixture — convert primary API */
export function ablationPing(label: string): string {
  return `pong:${label}`;
}
