/**
 * Optional inference TLS. Both cert and key paths must be set together.
 * Default remains HTTP on loopback when neither path is set.
 */

import { readFile } from "node:fs/promises";
import { Effect } from "effect";

export const INFERENCE_TLS_CERT_ENV = "CLAWQL_INFERENCE_TLS_CERT";
export const INFERENCE_TLS_KEY_ENV = "CLAWQL_INFERENCE_TLS_KEY";

export class InferenceTlsConfigError extends Error {
  override readonly name = "InferenceTlsConfigError";

  constructor(message: string) {
    super(message);
    this.name = "InferenceTlsConfigError";
  }
}

export type InferenceTlsDisabled = {
  enabled: false;
};

export type InferenceTlsEnabled = {
  enabled: true;
  certPath: string;
  keyPath: string;
};

export type InferenceTlsConfig = InferenceTlsDisabled | InferenceTlsEnabled;

export type InferenceTlsMaterial = {
  cert: Buffer;
  key: Buffer;
};

function trimmedPath(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value || undefined;
}

export function resolveInferenceTlsConfigEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<InferenceTlsConfig, InferenceTlsConfigError> {
  return Effect.try({
    try: () => resolveInferenceTlsConfig(env),
    catch: (cause) =>
      cause instanceof InferenceTlsConfigError
        ? cause
        : new InferenceTlsConfigError(cause instanceof Error ? cause.message : String(cause)),
  });
}

export function resolveInferenceTlsConfig(
  env: NodeJS.ProcessEnv = process.env
): InferenceTlsConfig {
  const certPath = trimmedPath(env, INFERENCE_TLS_CERT_ENV);
  const keyPath = trimmedPath(env, INFERENCE_TLS_KEY_ENV);
  if (!certPath && !keyPath) {
    return { enabled: false };
  }
  if (certPath && keyPath) {
    return { enabled: true, certPath, keyPath };
  }
  if (certPath && !keyPath) {
    throw new InferenceTlsConfigError(
      `${INFERENCE_TLS_CERT_ENV} is set but ${INFERENCE_TLS_KEY_ENV} is missing; set both or neither`
    );
  }
  throw new InferenceTlsConfigError(
    `${INFERENCE_TLS_KEY_ENV} is set but ${INFERENCE_TLS_CERT_ENV} is missing; set both or neither`
  );
}

export function assertInferenceTlsConfig(env: NodeJS.ProcessEnv = process.env): void {
  resolveInferenceTlsConfig(env);
}

export function loadInferenceTlsMaterialEffect(
  config: InferenceTlsEnabled
): Effect.Effect<InferenceTlsMaterial, InferenceTlsConfigError> {
  return Effect.tryPromise({
    try: async () => {
      const [cert, key] = await Promise.all([readFile(config.certPath), readFile(config.keyPath)]);
      return { cert, key };
    },
    catch: (cause) =>
      new InferenceTlsConfigError(
        `Failed to read inference TLS material: ${cause instanceof Error ? cause.message : String(cause)}`
      ),
  });
}

export function loadInferenceTlsMaterial(
  config: InferenceTlsEnabled
): Promise<InferenceTlsMaterial> {
  return Effect.runPromise(loadInferenceTlsMaterialEffect(config));
}
