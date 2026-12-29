import { join } from "node:path";
import { Effect } from "effect";
import {
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { DEFAULT_PIPELINE_CONFIG, type InferencePipelineConfig } from "./types.js";

const FILE_NAME = "pipeline.json";

export function resolvePipelineConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  return join(home, "Inference", FILE_NAME);
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

export function loadPipelineConfigEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<InferencePipelineConfig | null, Error> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolvePipelineConfigPath(env);
      try {
        return (await readJsonObjectFile(path, env)) as InferencePipelineConfig | null;
      } catch (cause) {
        // A damaged file reads as "not set up". A database failure must not.
        if (shouldUsePostgresJsonState(path, env)) throw cause;
        return null;
      }
    },
    catch: asError,
  });
}

/** Promise façade. */
export async function loadPipelineConfig(
  env: NodeJS.ProcessEnv = process.env
): Promise<InferencePipelineConfig | null> {
  return Effect.runPromise(loadPipelineConfigEffect(env));
}

export function savePipelineConfigEffect(
  config: InferencePipelineConfig,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, Error> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolvePipelineConfigPath(env);
      await writeJsonObjectFileAtomic(path, config, { env });
      return path;
    },
    catch: asError,
  });
}

/** Promise façade. */
export async function savePipelineConfig(
  config: InferencePipelineConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  return Effect.runPromise(savePipelineConfigEffect(config, env));
}

/**
 * Record how a run went. Changes only the run fields, so an operator who edits or
 * turns off the pipeline during a run is not overruled when it ends.
 */
export async function recordPipelineRun(
  run: Required<Pick<InferencePipelineConfig, "lastRunAt" | "lastRunStatus" | "lastRunDetail">>,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await updateJsonObject(
    resolvePipelineConfigPath(env),
    (current) => ({ ...current, ...run, updatedAt: new Date().toISOString() }),
    env
  );
}

export function buildPipelineConfig(
  input: Partial<InferencePipelineConfig> = {}
): InferencePipelineConfig {
  return {
    ...DEFAULT_PIPELINE_CONFIG,
    ...input,
    updatedAt: new Date().toISOString(),
  };
}
