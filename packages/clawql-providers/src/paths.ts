import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type ProvidersLockFile,
  type ProvidersVerifyResult,
  verifyProvidersLock,
} from "./digest.js";

/**
 * Resolve the monorepo / install root that contains `providers/`.
 * Honors `CLAWQL_PROVIDERS_ROOT` first (digest-pinned extract or custom layout).
 *
 * Env may be either:
 * - the install/repo root that contains a `providers/` child, or
 * - the `providers/` directory itself (basename must be `providers`).
 *
 * Without the env var, prefer the `clawql-mcp` package root (via
 * `createRequire`) when it still ships `providers/`. Else prefer the
 * `clawql-providers` install root when that package ships the staged tree
 * (D1 step 2b consumer path). Only then walk upward from `startDir`.
 *
 * Step-4 walk-up is for monorepo checkouts only. If the resolved start
 * directory contains a `node_modules` path segment (typical when code runs
 * from an installed package under a consumer app), skip the walk entirely
 * and throw — otherwise walking out of `node_modules/clawql-providers` would
 * falsely accept a consumer React/Next `providers/` folder when the installed
 * package lacks a staged tree (older version or broken install).
 */
export type ResolveProvidersRootOptions = {
  /**
   * When `CLAWQL_PROVIDERS_ROOT` is set, verify the tree against the shipped
   * lock (cached by lock file stats). Default true. Path-only tests pass false.
   */
  verifyOnLoad?: boolean;
};

export function resolveProvidersRoot(
  startDirOrOptions?: string | ResolveProvidersRootOptions,
  maybeOptions?: ResolveProvidersRootOptions
): string {
  const defaultStart = dirname(fileURLToPath(import.meta.url));
  let startDir = defaultStart;
  let options: ResolveProvidersRootOptions = {};
  if (typeof startDirOrOptions === "string") {
    startDir = startDirOrOptions;
    options = maybeOptions ?? {};
  } else if (startDirOrOptions) {
    options = startDirOrOptions;
  }

  const verifyOnLoad = options.verifyOnLoad !== false;
  const fromEnv = process.env.CLAWQL_PROVIDERS_ROOT?.trim();
  if (fromEnv) {
    const root = normalizeProvidersRootEnv(fromEnv);
    // Digest-pinned extract / custom layout: verify once per process (cached).
    if (verifyOnLoad) {
      assertProvidersRootMatchesLock(root);
    }
    return root;
  }

  const mcpRoot = tryResolveClawqlMcpRoot(startDir);
  if (mcpRoot && existsSync(join(mcpRoot, "providers"))) {
    return mcpRoot;
  }

  const providersPkgRoot = tryResolveClawqlProvidersPackageRoot(startDir);
  if (providersPkgRoot && existsSync(join(providersPkgRoot, "providers"))) {
    return providersPkgRoot;
  }

  // Step 4: monorepo walk-up only. Never walk out of an installed package tree
  // (consumer React/Next providers/ must not win when the install lacks a staged tree).
  const startAbs = resolve(startDir);
  if (startAbs.split(sep).includes("node_modules")) {
    throw new Error(
      "installed clawql-providers has no providers/ tree; upgrade to ≥0.2.0 or set CLAWQL_PROVIDERS_ROOT"
    );
  }

  let dir = startAbs;
  for (let i = 0; i < 14; i++) {
    if (existsSync(join(dir, "providers"))) {
      return resolve(dir);
    }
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

function normalizeProvidersRootEnv(fromEnv: string): string {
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

/**
 * Prefer the published/install root of `clawql-mcp` when resolvable from this
 * package (or from `startDir`). Returns undefined in the monorepo checkout
 * where the root package is named clawql-mcp but is not linked under
 * node_modules/clawql-mcp.
 */
export function tryResolveClawqlMcpRoot(
  fromPath: string = fileURLToPath(import.meta.url)
): string | undefined {
  try {
    const require = createRequire(fromPath);
    return dirname(require.resolve("clawql-mcp/package.json"));
  } catch {
    return undefined;
  }
}

/**
 * Install root of `clawql-providers` when resolvable (npm dependency or
 * workspace link). Used when clawql-mcp no longer ships `providers/` and the
 * digest-pinned tree lives in this package instead.
 */
export function tryResolveClawqlProvidersPackageRoot(
  fromPath: string = fileURLToPath(import.meta.url)
): string | undefined {
  try {
    const require = createRequire(fromPath);
    return dirname(require.resolve("clawql-providers/package.json"));
  } catch {
    // Monorepo: this file already lives inside clawql-providers — walk to package root.
    let dir = dirname(fromPath);
    for (let i = 0; i < 8; i++) {
      const pkg = join(dir, "package.json");
      if (existsSync(pkg)) {
        try {
          const name = JSON.parse(readFileSync(pkg, "utf8")).name;
          if (name === "clawql-providers") return dir;
        } catch {
          /* continue */
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return undefined;
  }
}

type VerifyCacheEntry = {
  lockMtimeMs: number;
  lockSize: number;
  result: ProvidersVerifyResult;
};

const verifyOnLoadCache = new Map<string, VerifyCacheEntry>();

/**
 * When `CLAWQL_PROVIDERS_ROOT` points at an extracted/vendored tree, check it
 * against the shipped lock. Result is cached by lock file mtime+size for the
 * process lifetime.
 */
export function assertProvidersRootMatchesLock(
  providersRoot: string,
  lockPath: string = resolveProvidersLockPath()
): ProvidersVerifyResult {
  if (!existsSync(lockPath)) {
    throw new Error(`providers lock missing: ${lockPath}`);
  }
  const st = statSync(lockPath);
  const cacheKey = `${providersRoot}\0${lockPath}`;
  const cached = verifyOnLoadCache.get(cacheKey);
  if (cached && cached.lockMtimeMs === st.mtimeMs && cached.lockSize === st.size) {
    if (!cached.result.ok) {
      throwProvidersVerifyFailed(cached.result);
    }
    return cached.result;
  }

  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as ProvidersLockFile;
  const result = verifyProvidersLock(join(providersRoot, "providers"), lock);
  verifyOnLoadCache.set(cacheKey, {
    lockMtimeMs: st.mtimeMs,
    lockSize: st.size,
    result,
  });
  if (!result.ok) {
    throwProvidersVerifyFailed(result);
  }
  return result;
}

/** Test helper — clear the on-load verify cache. */
export function clearProvidersVerifyOnLoadCache(): void {
  verifyOnLoadCache.clear();
}

function throwProvidersVerifyFailed(result: ProvidersVerifyResult): never {
  const sample = result.issues
    .slice(0, 5)
    .map((i) => JSON.stringify(i))
    .join("; ");
  throw new Error(
    `CLAWQL_PROVIDERS_ROOT tree failed providers.lock verify ` +
      `(${result.issues.length} issues): ${sample}`
  );
}
