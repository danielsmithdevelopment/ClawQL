/** The process audit trail is on unless `CLAWQL_WORM_ENABLED` turns it off. */
export function processWormEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CLAWQL_WORM_ENABLED?.trim().toLowerCase() ?? "";
  return !["0", "false", "off", "no"].includes(raw);
}
