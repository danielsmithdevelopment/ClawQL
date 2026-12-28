import { Context, Effect, Layer } from "effect";
import { readJsonObjectFile, updateJsonObject, writeJsonObjectFileAtomic } from "clawql-core";
import { ConfigError } from "../errors/payment-errors.js";
import { resolvePaymentsConfigPath } from "./paths.js";
import { PaymentsConfigSchema, type PaymentsConfig } from "./schema.js";

export { PaymentsConfigSchema, type PaymentsConfig };

/** Effect service for `payments.json` persistence. */
export class PaymentsConfigService extends Context.Service<
  PaymentsConfigService,
  {
    readonly load: () => Effect.Effect<PaymentsConfig, ConfigError>;
    readonly save: (config: PaymentsConfig) => Effect.Effect<string, ConfigError>;
    readonly merge: (
      patch: Partial<PaymentsConfig>
    ) => Effect.Effect<{ config: PaymentsConfig; path: string }, ConfigError>;
  }
>()("clawql/PaymentsConfigService") {}

function loadPaymentsConfigEffect(
  env: NodeJS.ProcessEnv
): Effect.Effect<PaymentsConfig, ConfigError> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolvePaymentsConfigPath(env);
      const parsed = await readJsonObjectFile(path, env);
      if (!parsed) return PaymentsConfigSchema.parse({});
      return PaymentsConfigSchema.parse(parsed);
    },
    catch: (cause) =>
      new ConfigError({
        reason: "failed to load payments config",
        cause,
      }),
  });
}

function savePaymentsConfigEffect(
  config: PaymentsConfig,
  env: NodeJS.ProcessEnv
): Effect.Effect<string, ConfigError> {
  return Effect.tryPromise({
    try: async () => {
      const path = resolvePaymentsConfigPath(env);
      await writeJsonObjectFileAtomic(path, config, { mode: 0o600, env });
      return path;
    },
    catch: (cause) =>
      new ConfigError({
        reason: "failed to save payments config",
        cause,
      }),
  });
}

export function paymentsConfigLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<PaymentsConfigService> {
  return Layer.succeed(
    PaymentsConfigService,
    PaymentsConfigService.of({
      load: () => loadPaymentsConfigEffect(env),
      save: (config) => savePaymentsConfigEffect(config, env),
      merge: (patch) =>
        Effect.tryPromise({
          try: async () => {
            const path = resolvePaymentsConfigPath(env);
            let config!: PaymentsConfig;
            await updateJsonObject(
              path,
              (parsed) => {
                const current = parsed
                  ? PaymentsConfigSchema.parse(parsed)
                  : PaymentsConfigSchema.parse({});
                config = PaymentsConfigSchema.parse({
                  ...current,
                  ...patch,
                  stripe: { ...current.stripe, ...patch.stripe },
                  x402: { ...current.x402, ...patch.x402 },
                });
                return config as unknown as Record<string, unknown>;
              },
              env
            );
            return { config, path };
          },
          catch: (cause) =>
            new ConfigError({
              reason: "failed to merge payments config",
              cause,
            }),
        }),
    })
  );
}
