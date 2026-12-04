import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Monorepo / install root containing `providers/` (clawql-mcp package root).
 * Honors `CLAWQL_PROVIDERS_ROOT` (digest-pinned extract). Works when this module
 * lives under `packages/clawql-api/dist/**`.
 */
export function getPackageRoot(): string {
  const fromEnv = process.env.CLAWQL_PROVIDERS_ROOT?.trim();
  if (fromEnv) {
    if (existsSync(join(fromEnv, "providers"))) return fromEnv;
    // Env may point at the providers directory itself.
    if (/[/\\]providers[/\\]?$/.test(fromEnv) && existsSync(fromEnv)) {
      return dirname(fromEnv.replace(/[/\\]+$/, "") || fromEnv);
    }
    throw new Error(
      `getPackageRoot: CLAWQL_PROVIDERS_ROOT=${fromEnv} does not resolve to a providers tree`
    );
  }

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, "providers"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("getPackageRoot: could not locate ClawQL repo root (missing providers/)");
}
