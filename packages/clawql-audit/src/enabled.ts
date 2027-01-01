/**
 * The one place that decides whether the WORM trail is on, and whether an action may run
 * without its entry. No imports, so callers can ask before they load `clawql-audit`.
 */

/** On unless `CLAWQL_WORM_ENABLED` is `0`, `false`, `off` or `no`. */
export function isWormEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CLAWQL_WORM_ENABLED?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

/** True for `CLAWQL_TIER=regulated` or `CLAWQL_WORM_REQUIRED=1`: no entry, no action. */
export function isWormRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLAWQL_TIER?.trim().toLowerCase() === "regulated") return true;
  const raw = env.CLAWQL_WORM_REQUIRED?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}
