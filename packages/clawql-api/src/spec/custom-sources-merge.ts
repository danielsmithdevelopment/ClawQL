/**
 * Merge user-added sources from ~/.ClawQL/sources.json into the operation index.
 */

import { writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { LoadedSpec, OpenAPIDoc } from "./spec-loader.js";
import { loadAddedSourceDocument } from "./spec-loader.js";
import type { Operation } from "./operation-types.js";
import { loadCliSourceOperations } from "./cli-source-loader.js";
import { loadMcpSourceOperations } from "./mcp-source-loader.js";
import { loadWebmcpSourceOperations } from "./webmcp-source-loader.js";
import {
  readCustomSourcesFile,
  resolveClawqlHome,
  getCustomSourceCacheDir,
} from "./custom-sources-store.js";
import type { CustomSourceEntry } from "./custom-sources-types.js";
import {
  assertSafeSourceId,
  resolveSafePathUnder,
  resolveSafeSourceCachePath,
} from "./custom-sources-security.js";
import type { GraphQLSourceConfig } from "./native-protocol-env.js";
import type { GrpcSourceConfig } from "./native-protocol-env.js";
import { applyOperationRiskToLoadedOps } from "../risk/operation-risk-service.js";
import { Effect } from "effect";

/** Marks operations whose address came from a source someone added, not from the bundle. */
const fromCustomSource = (ops: Operation[], providerNames: ReadonlySet<string>): Operation[] =>
  ops.map((op) => ({
    ...op,
    customSource: true,
    ...(op.specLabel && providerNames.has(op.specLabel.toLowerCase())
      ? { sharesNameWithProvider: true }
      : {}),
  }));

function mergeOps(base: Operation[], extra: Operation[]): Operation[] {
  if (extra.length === 0) return base;
  const seen = new Set(base.map((o) => o.id));
  const merged = [...base];
  for (const op of extra) {
    let id = op.id;
    if (seen.has(id)) {
      id = `${op.specLabel ?? "custom"}::${op.id}`;
      let n = 2;
      while (seen.has(id)) id = `${op.specLabel ?? "custom"}::${op.id}__${n++}`;
    }
    seen.add(id);
    merged.push(id === op.id ? op : { ...op, id });
  }
  return merged;
}

/** Names that already mean a provider: every built-in one, and each one loaded now. */
async function providerNamesIn(loaded: readonly Operation[]): Promise<ReadonlySet<string>> {
  const { listBuiltInProviderNames } = await import("./provider-registry.js");
  const names = new Set(await listBuiltInProviderNames());
  for (const op of loaded) if (op.specLabel) names.add(op.specLabel.toLowerCase());
  return names;
}

async function loadAddedDocument(
  entry: CustomSourceEntry,
  home: string
): Promise<{ readonly operations: Operation[]; readonly openapi: OpenAPIDoc } | null> {
  if (!entry.cachePath) {
    console.error(`[spec-loader] Custom source "${entry.id}" missing cachePath`);
    return null;
  }
  const abs = resolveSafeSourceCachePath(home, entry.id, entry.cachePath);
  try {
    const loaded = await loadAddedSourceDocument(abs, entry.url);
    return {
      openapi: loaded.openapi,
      operations: loaded.operations.map((op) => ({
        ...op,
        specLabel: entry.id,
        id: `${entry.id}::${op.id}`,
      })),
    };
  } catch (e: unknown) {
    console.error(
      `[spec-loader] Custom source "${entry.id}" load failed:`,
      e instanceof Error ? e.message : e
    );
    return null;
  }
}

async function loadOpenApiLikeSourceImpl(
  entry: CustomSourceEntry,
  home: string
): Promise<Operation[]> {
  return (await loadAddedDocument(entry, home))?.operations ?? [];
}

export function loadOpenApiLikeSourceEffect(
  entry: CustomSourceEntry,
  home: string
): Effect.Effect<Operation[], Error> {
  return Effect.tryPromise({
    try: () => loadOpenApiLikeSourceImpl(entry, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link loadOpenApiLikeSourceEffect} for Effect callers. */
export async function loadOpenApiLikeSource(
  entry: CustomSourceEntry,
  home: string
): Promise<Operation[]> {
  return Effect.runPromise(loadOpenApiLikeSourceEffect(entry, home));
}

function toGraphqlConfig(entry: CustomSourceEntry, home: string): GraphQLSourceConfig | null {
  const endpoint = entry.graphqlEndpoint?.trim();
  if (!endpoint) return null;
  const cacheAbs = entry.cachePath
    ? resolveSafeSourceCachePath(home, entry.id, entry.cachePath)
    : undefined;
  const isIntrospection = entry.cachePath?.includes("introspection");
  return {
    name: entry.id,
    endpoint,
    ...(cacheAbs
      ? isIntrospection
        ? { introspectionPath: cacheAbs }
        : { schemaPath: cacheAbs }
      : {}),
  };
}

function toGrpcConfig(entry: CustomSourceEntry, home: string): GrpcSourceConfig | null {
  const endpoint = entry.grpcEndpoint?.trim();
  const protoPath = entry.protoPath?.trim();
  if (!endpoint || !protoPath) return null;
  return {
    name: entry.id,
    endpoint,
    protoPath: resolveSafePathUnder(home, protoPath),
    insecure: entry.grpcInsecure === true,
  };
}

/**
 * Load operations for a single custom source entry (preview / propose path).
 * Does not merge into the global index or write `sources.json`.
 */
async function loadOperationsForCustomSourceEntryImpl(
  entry: CustomSourceEntry,
  home = resolveClawqlHome()
): Promise<Operation[]> {
  if (entry.kind === "openapi" || entry.kind === "discovery") {
    return loadOpenApiLikeSource(entry, home);
  }
  if (entry.kind === "graphql") {
    const cfg = toGraphqlConfig(entry, home);
    if (!cfg) return [];
    const { loadGraphqlNativeOperationsFromConfigs } = await import("./graphql-native-loader.js");
    const sharesName = (await providerNamesIn([])).has(cfg.name.toLowerCase());
    return loadGraphqlNativeOperationsFromConfigs([{ ...cfg, addedSource: { sharesName } }]);
  }
  if (entry.kind === "grpc") {
    const cfg = toGrpcConfig(entry, home);
    if (!cfg) return [];
    const { loadGrpcNativeOperationsFromConfigs } = await import("./grpc-native-loader.js");
    const sharesName = (await providerNamesIn([])).has(cfg.name.toLowerCase());
    return loadGrpcNativeOperationsFromConfigs([{ ...cfg, addedSource: { sharesName } }]);
  }
  if (entry.kind === "mcp") {
    return loadMcpSourceOperations([entry]);
  }
  if (entry.kind === "cli") {
    return loadCliSourceOperations([entry]);
  }
  if (entry.kind === "webmcp") {
    return loadWebmcpSourceOperations([entry]);
  }
  return [];
}

export function loadOperationsForCustomSourceEntryEffect(
  entry: CustomSourceEntry,
  home = resolveClawqlHome()
): Effect.Effect<Operation[], Error> {
  return Effect.tryPromise({
    try: () => loadOperationsForCustomSourceEntryImpl(entry, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link loadOperationsForCustomSourceEntryEffect} for Effect callers. */
export async function loadOperationsForCustomSourceEntry(
  entry: CustomSourceEntry,
  home = resolveClawqlHome()
): Promise<Operation[]> {
  return Effect.runPromise(loadOperationsForCustomSourceEntryEffect(entry, home));
}

async function mergeCustomSourceOperationsImpl(loaded: LoadedSpec): Promise<LoadedSpec> {
  const home = resolveClawqlHome();
  const file = await readCustomSourcesFile(home);
  let operations = loaded.operations;
  const openapis = loaded.openapis ? [...loaded.openapis] : loaded.openapi ? [loaded.openapi] : [];
  let addedDocuments = false;

  if (file.sources.length > 0) {
    const providerNames = await providerNamesIn(loaded.operations);
    if (!loaded.multi) {
      // The single document becomes the first of several, so its operations must say so.
      operations = operations.map((op) =>
        op.specIndex === undefined && (op.protocolKind ?? "openapi") === "openapi"
          ? { ...op, specIndex: 0 }
          : op
      );
    }
    const openapiLike = file.sources.filter((s) => s.kind === "openapi" || s.kind === "discovery");
    for (const entry of openapiLike) {
      const added = await loadAddedDocument(entry, home);
      if (!added) continue;
      const specIndex = openapis.push(added.openapi) - 1;
      addedDocuments = true;
      operations = mergeOps(
        operations,
        fromCustomSource(
          added.operations.map((op) => ({ ...op, specIndex })),
          providerNames
        )
      );
    }

    const gqlConfigs = file.sources
      .filter((s) => s.kind === "graphql")
      .map((e) => toGraphqlConfig(e, home))
      .filter((c): c is GraphQLSourceConfig => c !== null);
    if (gqlConfigs.length) {
      const { loadGraphqlNativeOperationsFromConfigs } = await import("./graphql-native-loader.js");
      const gqlOps = await loadGraphqlNativeOperationsFromConfigs(
        gqlConfigs.map((c) => ({
          ...c,
          addedSource: { sharesName: providerNames.has(c.name.toLowerCase()) },
        }))
      );
      operations = mergeOps(operations, fromCustomSource(gqlOps, providerNames));
    }

    const grpcConfigs = file.sources
      .filter((s) => s.kind === "grpc")
      .map((e) => toGrpcConfig(e, home))
      .filter((c): c is GrpcSourceConfig => c !== null);
    if (grpcConfigs.length) {
      const { loadGrpcNativeOperationsFromConfigs } = await import("./grpc-native-loader.js");
      const grpcOps = await loadGrpcNativeOperationsFromConfigs(
        grpcConfigs.map((c) => ({
          ...c,
          addedSource: { sharesName: providerNames.has(c.name.toLowerCase()) },
        }))
      );
      operations = mergeOps(operations, fromCustomSource(grpcOps, providerNames));
    }

    const mcpOps = await loadMcpSourceOperations(file.sources);
    operations = mergeOps(operations, mcpOps);

    const cliOps = await loadCliSourceOperations(file.sources);
    operations = mergeOps(operations, cliOps);

    const webmcpOps = await loadWebmcpSourceOperations(file.sources);
    operations = mergeOps(operations, webmcpOps);

    const added = operations.length - loaded.operations.length;
    if (added > 0) {
      console.error(`[spec-loader] Merged ${added} custom source operation(s) from sources.json`);
    }
  }

  const trustedFromSources = file.sources
    .filter((s) => s.kind === "mcp" && s.trusted === true)
    .map((s) => s.id);

  // Always classify risk — including when sources.json is empty (bundled OpenAPI / native ops).
  const withRisk = await applyOperationRiskToLoadedOps(operations, {
    extraTrustedMcpSources: trustedFromSources,
    home,
  });

  return {
    ...loaded,
    operations: withRisk,
    ...(openapis.length > 1 || addedDocuments ? { openapis, multi: true } : {}),
  };
}

export function mergeCustomSourceOperationsEffect(
  loaded: LoadedSpec
): Effect.Effect<LoadedSpec, Error> {
  return Effect.tryPromise({
    try: () => mergeCustomSourceOperationsImpl(loaded),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link mergeCustomSourceOperationsEffect} for Effect callers. */
export async function mergeCustomSourceOperations(loaded: LoadedSpec): Promise<LoadedSpec> {
  return Effect.runPromise(mergeCustomSourceOperationsEffect(loaded));
}

/**
 * Persist fetched spec body for openapi/discovery/graphql/grpc URL sources.
 */
async function cacheCustomSourceBodyImpl(
  entry: CustomSourceEntry,
  bodyText: string,
  home = resolveClawqlHome()
): Promise<CustomSourceEntry> {
  const safeEntry = { ...entry, id: assertSafeSourceId(entry.id) };
  const dir = getCustomSourceCacheDir(safeEntry.id, home);
  let filename:
    | "spec.json"
    | "schema.graphql"
    | "introspection.json"
    | "service.proto"
    | "openapi.yaml"
    | "openapi.json" = "spec.json";
  if (entry.kind === "graphql" && bodyText.includes("type ")) filename = "schema.graphql";
  else if (entry.kind === "graphql") filename = "introspection.json";
  else if (entry.kind === "grpc") filename = "service.proto";
  else if (entry.kind === "openapi" && bodyText.trim().startsWith("openapi:"))
    filename = "openapi.yaml";
  else if (entry.kind === "openapi") filename = "openapi.json";

  let toWrite = bodyText;
  if (entry.kind === "openapi" && bodyText.includes('"swagger": "2.0"')) {
    const { convertObj } = await import("swagger2openapi");
    const { openapi } = await convertObj(JSON.parse(bodyText) as object, {
      patch: true,
      warnOnly: true,
    });
    toWrite = JSON.stringify(openapi, null, 2);
    filename = "openapi.json";
  }

  const filePath = resolve(dir, filename);
  if (filePath !== dir && !filePath.startsWith(`${dir}${sep}`)) {
    throw new Error("Invalid cache file path");
  }
  await writeFile(filePath, toWrite, "utf8");
  const cachePath = `sources/${safeEntry.id}/${filename}`;
  return { ...safeEntry, cachePath };
}

export function cacheCustomSourceBodyEffect(
  entry: CustomSourceEntry,
  bodyText: string,
  home = resolveClawqlHome()
): Effect.Effect<CustomSourceEntry, Error> {
  return Effect.tryPromise({
    try: () => cacheCustomSourceBodyImpl(entry, bodyText, home),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link cacheCustomSourceBodyEffect} for Effect callers. */
export async function cacheCustomSourceBody(
  entry: CustomSourceEntry,
  bodyText: string,
  home = resolveClawqlHome()
): Promise<CustomSourceEntry> {
  return Effect.runPromise(cacheCustomSourceBodyEffect(entry, bodyText, home));
}
