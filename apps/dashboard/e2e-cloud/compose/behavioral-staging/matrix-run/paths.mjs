/**
 * Portable paths for the on-demand behavioral matrix.
 * Defaults resolve from this checkout. Override with:
 *   CLAWQL_REPO_ROOT, CLAWQL_BEHAVIORAL_RUNTIME, CLAWQL_BEHAVIORAL_EVIDENCE, CLAWQL_CHROME_PATH
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** behavioral-staging directory */
export const stagingRoot = join(here, "..");

export const repoRoot =
  process.env.CLAWQL_REPO_ROOT?.trim() || join(stagingRoot, "../../../../..");

export const runtimeDir =
  process.env.CLAWQL_BEHAVIORAL_RUNTIME?.trim() || join(repoRoot, ".behavioral-staging-runtime");

export const evidenceDir =
  process.env.CLAWQL_BEHAVIORAL_EVIDENCE?.trim() ||
  join(repoRoot, ".behavioral-staging-evidence");

export const dashboardPackageJson = join(repoRoot, "apps/dashboard/package.json");

export function chromeExecutable() {
  const override = process.env.CLAWQL_CHROME_PATH?.trim();
  if (override) return override;
  const cache = join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return undefined;
  const dirs = readdirSync(cache)
    .filter((name) => name.startsWith("chromium-"))
    .sort()
    .reverse();
  for (const dir of dirs) {
    const candidate = join(cache, dir, "chrome-linux64/chrome");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
