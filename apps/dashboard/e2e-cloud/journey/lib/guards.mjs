/**
 * Launch-journey guards. The product under test must be the production images.
 * CLAWQL_E2E_HARNESS and related façades are refused.
 */

export const HARNESS_FLAGS = [
  "CLAWQL_E2E_HARNESS",
  "CLAWQL_MANAGED_AUTH_MOCK",
  "CLAWQL_DESKTOP_MANAGED_FIXTURE",
];

export function harnessFlagsSet(env = process.env) {
  return HARNESS_FLAGS.filter((name) => {
    const value = env[name];
    return value === "1" || value === "true";
  });
}

export function assertHarnessOff(env = process.env) {
  const set = harnessFlagsSet(env);
  if (set.length > 0) {
    throw new Error(
      `Launch journey refuses ${set.join(", ")}. Production images must run with those flags unset.`
    );
  }
}

export function assertProductionConsoleUrl(baseUrl) {
  const url = String(baseUrl ?? "");
  if (!url) {
    throw new Error("CLAWQL_JOURNEY_CONSOLE_URL is required");
  }
  if (/:(3040)\b/.test(url)) {
    throw new Error("Launch journey refuses next dev on port 3040. Use the production Docker image.");
  }
}

export function redactSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}
