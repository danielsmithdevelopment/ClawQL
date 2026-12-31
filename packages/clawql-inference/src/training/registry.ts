import { join } from "node:path";
import type { DomainAdapterRecord, DomainAdapterTierMap } from "./types.js";
import { Effect } from "effect";
import {
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";

const FILE_NAME = "tier-map.adapters.json";

export function resolveDomainAdapterMapPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  return join(home, "Inference", FILE_NAME);
}

async function loadDomainAdapterMapImpl(
  env: NodeJS.ProcessEnv = process.env
): Promise<DomainAdapterTierMap> {
  const path = resolveDomainAdapterMapPath(env);
  try {
    return ((await readJsonObjectFile(path, env)) ?? {}) as DomainAdapterTierMap;
  } catch (cause) {
    // A damaged file means no adapters. A database failure must not.
    if (shouldUsePostgresJsonState(path, env)) throw cause;
    return {};
  }
}

export function loadDomainAdapterMapEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<DomainAdapterTierMap, Error> {
  return Effect.tryPromise({
    try: () => loadDomainAdapterMapImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link loadDomainAdapterMapEffect} for Effect callers. */
export async function loadDomainAdapterMap(
  env: NodeJS.ProcessEnv = process.env
): Promise<DomainAdapterTierMap> {
  return Effect.runPromise(loadDomainAdapterMapEffect(env));
}

async function saveDomainAdapterMapImpl(
  map: DomainAdapterTierMap,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const path = resolveDomainAdapterMapPath(env);
  await writeJsonObjectFileAtomic(path, map, { env });
  return path;
}

export function saveDomainAdapterMapEffect(
  map: DomainAdapterTierMap,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, Error> {
  return Effect.tryPromise({
    try: () => saveDomainAdapterMapImpl(map, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link saveDomainAdapterMapEffect} for Effect callers. */
export async function saveDomainAdapterMap(
  map: DomainAdapterTierMap,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  return Effect.runPromise(saveDomainAdapterMapEffect(map, env));
}

export type PromoteDomainAdapterInput = {
  domain: string;
  version: string;
  adapter: DomainAdapterRecord;
  tier?: "frugal" | "standard" | "frontier";
  env?: NodeJS.ProcessEnv;
};

/** Promote (or replace) a domain adapter; previous path retained for rollback. */
async function promoteDomainAdapterImpl(
  input: PromoteDomainAdapterInput
): Promise<{ path: string; map: DomainAdapterTierMap }> {
  const env = input.env ?? process.env;
  const tier = input.tier ?? "frugal";
  const path = resolveDomainAdapterMapPath(env);
  const map = await updateJsonObject(
    path,
    (current) => {
      const stored = (current ?? {}) as DomainAdapterTierMap;
      const tierBlock = stored[tier] ?? { base: undefined, adapters: {} };
      const existing = tierBlock.adapters?.[input.domain];
      const next: DomainAdapterRecord = {
        ...input.adapter,
        previousPath:
          existing && typeof existing === "object" ? existing.path : input.adapter.previousPath,
        promotedAt: input.adapter.promotedAt ?? new Date().toISOString(),
      };
      return {
        ...stored,
        [tier]: { ...tierBlock, adapters: { ...tierBlock.adapters, [input.domain]: next } },
      };
    },
    env
  );
  return { path, map: map as DomainAdapterTierMap };
}

export function promoteDomainAdapterEffect(
  input: PromoteDomainAdapterInput
): Effect.Effect<{ path: string; map: DomainAdapterTierMap }, Error> {
  return Effect.tryPromise({
    try: () => promoteDomainAdapterImpl(input),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link promoteDomainAdapterEffect} for Effect callers. */
export async function promoteDomainAdapter(
  input: PromoteDomainAdapterInput
): Promise<{ path: string; map: DomainAdapterTierMap }> {
  return Effect.runPromise(promoteDomainAdapterEffect(input));
}

async function rollbackDomainAdapterImpl(
  domain: string,
  options?: { tier?: "frugal" | "standard" | "frontier"; env?: NodeJS.ProcessEnv }
): Promise<{ path: string; map: DomainAdapterTierMap; rolledBack: boolean }> {
  const env = options?.env ?? process.env;
  const tier = options?.tier ?? "frugal";
  const path = resolveDomainAdapterMapPath(env);
  const previousOf = (map: DomainAdapterTierMap) => {
    const adapter = map[tier]?.adapters?.[domain];
    return adapter && typeof adapter === "object" && adapter.previousPath ? adapter : null;
  };
  const before = await loadDomainAdapterMap(env);
  if (!previousOf(before)) return { path, map: before, rolledBack: false };
  let rolledBack = false;
  const map = await updateJsonObject(
    path,
    (current) => {
      const stored = (current ?? {}) as DomainAdapterTierMap;
      const adapter = previousOf(stored);
      rolledBack = adapter !== null;
      if (!adapter) return { ...stored };
      const restored: DomainAdapterRecord = {
        ...adapter,
        path: adapter.previousPath!,
        previousPath: adapter.path,
        promotedAt: new Date().toISOString(),
      };
      return {
        ...stored,
        [tier]: { ...stored[tier], adapters: { ...stored[tier]?.adapters, [domain]: restored } },
      };
    },
    env
  );
  return { path, map: map as DomainAdapterTierMap, rolledBack };
}

export function rollbackDomainAdapterEffect(
  domain: string,
  options?: { tier?: "frugal" | "standard" | "frontier"; env?: NodeJS.ProcessEnv }
): Effect.Effect<{ path: string; map: DomainAdapterTierMap; rolledBack: boolean }, Error> {
  return Effect.tryPromise({
    try: () => rollbackDomainAdapterImpl(domain, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link rollbackDomainAdapterEffect} for Effect callers. */
export async function rollbackDomainAdapter(
  domain: string,
  options?: { tier?: "frugal" | "standard" | "frontier"; env?: NodeJS.ProcessEnv }
): Promise<{ path: string; map: DomainAdapterTierMap; rolledBack: boolean }> {
  return Effect.runPromise(rollbackDomainAdapterEffect(domain, options));
}

export function listDomainAdapters(
  map: DomainAdapterTierMap,
  domain?: string,
  tier: "frugal" | "standard" | "frontier" = "frugal"
): Record<string, DomainAdapterRecord | null> {
  const adapters = map[tier]?.adapters ?? {};
  if (!domain) return adapters;
  return { [domain]: adapters[domain] ?? null };
}
