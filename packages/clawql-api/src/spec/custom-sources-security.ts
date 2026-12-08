/**
 * Security helpers for user-provided custom source ids and fetch URLs.
 *
 * URL / SSRF checks are owned by `clawql-core` egress (audit 5.07); this module
 * re-exports them so existing `clawql-api` import paths keep working.
 */

import { join, resolve, sep } from "node:path";
import { Effect } from "effect";
import {
  assertSafeSourceFetchUrl,
  assertSafeSourceFetchUrlResolved,
  assertSafeSourceFetchUrlResolvedEffect,
  expandIpv4MappedIpv6,
  fetchSafeSourceUrl as fetchSafeSourceUrlCore,
  fetchSafeSourceUrlEffect as fetchSafeSourceUrlEffectCore,
  fetchSafeSourceUrlImpl,
  isPrivateOrLoopbackIp,
  type DnsLookupFn,
  type FetchSafeSourceUrlOptions,
} from "clawql-core";

export {
  assertSafeSourceFetchUrl,
  assertSafeSourceFetchUrlResolved,
  assertSafeSourceFetchUrlResolvedEffect,
  expandIpv4MappedIpv6,
  isPrivateOrLoopbackIp,
};

/**
 * Canonical form for reserved-id checks: NFKC, lower-case, `_` → `-`.
 * Used so `Clawql_Memory` / `CLAWQL-memory` collide with `clawql-memory`.
 */
export function normalizeSourceIdForReservedCheck(id: string): string {
  return id.trim().normalize("NFKC").toLowerCase().replace(/_/g, "-");
}

/**
 * Source ids reserved for ClawQL IFC / native tools — agents and custom
 * OpenAPI/GraphQL/gRPC sources must not register them (label squatting).
 */
export function isReservedSourceId(id: string): boolean {
  const s = normalizeSourceIdForReservedCheck(id);
  if (!s) return false;
  if (s === "public" || s === "clawql") return true;
  if (s.startsWith("clawql-")) return true;
  if (s === "source" || s.startsWith("source-") || s.startsWith("source:")) return true;
  return false;
}

/**
 * Validate a source id for loaders (MCP / GraphQL / gRPC / WebMCP).
 * Returns the normalized id, or `null` when reserved/invalid (caller quarantines).
 */
export function tryLoadableSourceId(id: string): string | null {
  try {
    return assertSafeSourceId(id);
  } catch {
    return null;
  }
}

/** Effect form of {@link assertSafeSourceId}. Fails with the thrown `Error`. */
export function assertSafeSourceIdEffect(id: string): Effect.Effect<string, Error> {
  return Effect.try({
    try: () => assertSafeSourceId(id),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Reject path traversal, reserved IFC names, and unsafe characters in source ids. */
export function assertSafeSourceId(id: string): string {
  const s = id.trim();
  if (!s || s.length > 64) {
    throw new Error("Invalid source id: must be 1–64 characters.");
  }
  const first = s[0]!;
  if (!((first >= "a" && first <= "z") || (first >= "0" && first <= "9"))) {
    throw new Error("Invalid source id: use lowercase letters, digits, and hyphens only.");
  }
  for (let i = 1; i < s.length; i += 1) {
    const ch = s[i]!;
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "-") {
      continue;
    }
    throw new Error("Invalid source id: use lowercase letters, digits, and hyphens only.");
  }
  if (isReservedSourceId(s)) {
    throw new Error(
      `Invalid source id: "${s}" is reserved (ClawQL native / IFC). Choose another id.`
    );
  }
  return s;
}

/** Resolve a relative path under a base directory; rejects traversal outside base. */
export function resolveSafePathUnder(base: string, relative: string): string {
  const root = resolve(base);
  const abs = resolve(root, relative);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    throw new Error("Invalid path: must stay within the source home directory.");
  }
  return abs;
}

/**
 * Resolve a custom-source `cachePath` under `$CLAWQL_HOME/sources/<id>/` only.
 * Rejects `sources/<id>/../vault/...` style paths that stay under home but leave the id tree.
 */
export function resolveSafeSourceCachePath(
  home: string,
  sourceId: string,
  cachePath: string
): string {
  const id = assertSafeSourceId(sourceId);
  const normalized = cachePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const prefix = `sources/${id}/`;
  if (!normalized.startsWith(prefix) || normalized.includes("\0")) {
    throw new Error(`Invalid cachePath: must be under sources/${id}/ (got ${cachePath}).`);
  }
  const rest = normalized.slice(prefix.length);
  if (!rest || rest.split("/").some((seg) => seg === ".." || seg === "")) {
    throw new Error(`Invalid cachePath: must stay under sources/${id}/.`);
  }
  return resolveSafePathUnder(join(home, "sources", id), rest);
}

export type ApiFetchSafeSourceUrlOptions = FetchSafeSourceUrlOptions & {
  lookup?: DnsLookupFn;
};

/**
 * Fetch a user URL only after SSRF validation.
 * Default path uses clawql-core connect-time guarded DNS (undici Agent).
 *
 * Legacy `(raw, fetchFn)`: global `fetch` identity → guarded core path; any
 * other function is {@link FetchSafeSourceUrlOptions.unsafeFetchForTests}
 * (dispatcher is still passed in `init` — honor it or knowingly skip
 * connect-time rebinding protection).
 */
export function fetchSafeSourceUrlEffect(
  raw: string,
  fetchFnOrOptions?: typeof fetch | ApiFetchSafeSourceUrlOptions
): Effect.Effect<{ url: URL; response: Response }, Error> {
  if (typeof fetchFnOrOptions === "function") {
    if (fetchFnOrOptions === fetch) {
      return fetchSafeSourceUrlEffectCore(raw);
    }
    return Effect.tryPromise({
      try: () =>
        fetchSafeSourceUrlImpl(raw, {
          unsafeFetchForTests: (input, init) =>
            fetchFnOrOptions(input, init as RequestInit | undefined),
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  }
  return fetchSafeSourceUrlEffectCore(raw, fetchFnOrOptions);
}

/** Promise façade — prefer {@link fetchSafeSourceUrlEffect} for Effect callers. */
export async function fetchSafeSourceUrl(
  raw: string,
  fetchFnOrOptions?: typeof fetch | ApiFetchSafeSourceUrlOptions
): Promise<{ url: URL; response: Response }> {
  if (typeof fetchFnOrOptions === "function") {
    return Effect.runPromise(fetchSafeSourceUrlEffect(raw, fetchFnOrOptions));
  }
  return fetchSafeSourceUrlCore(raw, fetchFnOrOptions);
}
