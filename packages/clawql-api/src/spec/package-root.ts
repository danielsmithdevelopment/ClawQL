import { resolveProvidersRoot } from "clawql-providers";

/**
 * Monorepo / install root containing `providers/` (clawql-mcp package root).
 * Delegates to `clawql-providers` so `CLAWQL_PROVIDERS_ROOT` and walk rules stay single-sourced.
 */
export function getPackageRoot(): string {
  return resolveProvidersRoot();
}
