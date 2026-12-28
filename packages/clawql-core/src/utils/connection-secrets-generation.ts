/**
 * Shared org connection-secrets cache generation counter.
 *
 * Stored in `Connections/secrets-generation.json` (allowlisted in `clawql_state`
 * when `CLAWQL_STATE_DATABASE_URL` is set) so multiple console/gateway replicas
 * share one monotonic invalidation counter without ever storing secret values
 * in Postgres.
 */

import { join } from "node:path";
import { Effect } from "effect";

import { readJsonObjectFile, updateJsonObject } from "./atomic-json-file.js";

/** Relative path under `$ORG_HOME` holding ONLY `{ version, generation, updatedAt }`. */
export const CONNECTION_SECRETS_GENERATION_STATE_REL = "Connections/secrets-generation.json";

export type ConnectionSecretsGenerationState = {
  readonly version: 1;
  readonly generation: number;
  readonly updatedAt: string;
};

function parseGeneration(body: Record<string, unknown> | null): number {
  const raw = body?.generation;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return 0;
}

export function connectionSecretsGenerationStatePath(orgHome: string): string {
  return join(orgHome, CONNECTION_SECRETS_GENERATION_STATE_REL);
}

/**
 * Read the current connection-secrets generation counter (0 when not yet bumped).
 */
export const readConnectionSecretsGenerationEffect = (input: {
  readonly orgHome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.tryPromise({
    try: async () => {
      const body = await readJsonObjectFile(
        connectionSecretsGenerationStatePath(input.orgHome),
        input.env ?? process.env
      );
      return parseGeneration(body);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/**
 * Atomically bump the monotonic connection-secrets generation counter via CAS
 * (`updateJsonObject`). Never stores any secret material.
 */
export const bumpConnectionSecretsGenerationEffect = (input: {
  readonly orgHome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ConnectionSecretsGenerationState, Error> =>
  Effect.tryPromise({
    try: async () => {
      const updated = await updateJsonObject(
        connectionSecretsGenerationStatePath(input.orgHome),
        (current) => ({
          version: 1,
          generation: parseGeneration(current) + 1,
          updatedAt: new Date().toISOString(),
        }),
        input.env ?? process.env
      );
      return {
        version: 1 as const,
        generation: parseGeneration(updated),
        updatedAt: typeof updated.updatedAt === "string" ? updated.updatedAt : "",
      };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export function readConnectionSecretsGeneration(input: {
  readonly orgHome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  return Effect.runPromise(readConnectionSecretsGenerationEffect(input));
}

export function bumpConnectionSecretsGenerationState(input: {
  readonly orgHome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<ConnectionSecretsGenerationState> {
  return Effect.runPromise(bumpConnectionSecretsGenerationEffect(input));
}
