/**
 * V1 / audit 8.01 — Pulumi must refuse dashboard harness / mock flags so a
 * managed production deploy cannot turn on e2e-passkey or mock auth.
 */
export const DASHBOARD_HARNESS_FORBIDDEN_FLAGS = [
  "CLAWQL_E2E_HARNESS",
  "CLAWQL_MANAGED_AUTH_MOCK",
  "CLAWQL_DESKTOP_MANAGED_FIXTURE",
] as const;

export type DashboardHarnessForbiddenFlag = (typeof DASHBOARD_HARNESS_FORBIDDEN_FLAGS)[number];

function envTruthy(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const t = raw.trim().toLowerCase();
  return t === "1" || t === "true" || t === "yes" || t === "on";
}

/**
 * Throw when any forbidden harness flag is truthy in a string map (Pulumi
 * config keys, Helm-style env overlays, or user-data exports).
 */
export function assertNoDashboardHarnessFlags(
  env: Record<string, string | undefined>,
  source = "pulumi"
): void {
  for (const flag of DASHBOARD_HARNESS_FORBIDDEN_FLAGS) {
    if (!envTruthy(env[flag])) continue;
    throw new Error(
      `${source} refuses truthy ${flag}=${JSON.stringify(env[flag])} ` +
        `(V1 / audit 8.01 — harness and mock auth are non-production only)`
    );
  }
}
