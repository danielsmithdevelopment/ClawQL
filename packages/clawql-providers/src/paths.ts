import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolve the monorepo / install root that contains `providers/`.
 * Honors `CLAWQL_PROVIDERS_ROOT` first (digest-pinned extract or custom layout).
 */
export function resolveProvidersRoot(
  startDir: string = dirname(fileURLToPath(import.meta.url))
): string {
  const fromEnv = process.env.CLAWQL_PROVIDERS_ROOT?.trim();
  if (fromEnv) {
    if (!existsSync(join(fromEnv, "providers")) && !existsSync(fromEnv)) {
      throw new Error(
        `CLAWQL_PROVIDERS_ROOT=${fromEnv} does not contain providers/ (and is not a providers tree)`
      );
    }
    // Allow either repo root (…/providers) or the providers directory itself.
    if (existsSync(join(fromEnv, "providers"))) return fromEnv;
    return dirname(fromEnv);
  }

  let dir = startDir;
  for (let i = 0; i < 14; i++) {
    if (existsSync(join(dir, "providers"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "resolveProvidersRoot: could not locate ClawQL providers/ (set CLAWQL_PROVIDERS_ROOT)"
  );
}

/** Absolute path to the committed providers lock shipped with this package. */
export function resolveProvidersLockPath(
  packageDir: string = join(dirname(fileURLToPath(import.meta.url)), "..")
): string {
  return join(packageDir, "digests", "providers.lock.json");
}
