import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Resolve the monorepo / install root that contains `providers/`.
 * Honors `CLAWQL_PROVIDERS_ROOT` first (digest-pinned extract or custom layout).
 *
 * Env may be either:
 * - the install/repo root that contains a `providers/` child, or
 * - the `providers/` directory itself (basename must be `providers`).
 */
export function resolveProvidersRoot(
  startDir: string = dirname(fileURLToPath(import.meta.url))
): string {
  const fromEnv = process.env.CLAWQL_PROVIDERS_ROOT?.trim();
  if (fromEnv) {
    const normalized = fromEnv.replace(/[/\\]+$/, "") || fromEnv;
    if (existsSync(join(normalized, "providers"))) {
      return normalized;
    }
    // Allow pointing at the providers directory itself — only when named `providers`.
    if (basename(normalized) === "providers" && existsSync(normalized)) {
      return dirname(normalized);
    }
    throw new Error(
      `CLAWQL_PROVIDERS_ROOT=${fromEnv} does not resolve to a providers tree ` +
        `(expected a root containing providers/, or a directory named providers/)`
    );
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
