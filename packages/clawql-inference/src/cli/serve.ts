import { isWormEnabled, isWormRequired } from "clawql-audit/enabled";
import { bootProcessWormFromEnvEffect } from "clawql-audit";
import { createConsoleAuditEncryptedEntriesChecker } from "clawql-core";
import { createInferenceGatewayAsync } from "../gateway.js";
import { runInferenceHttpServer } from "../api/server.js";
import { maybeInitInferenceOtelTracing } from "../observability/otel-tracing.js";
import { registerInferencePoolShutdownHooks } from "../store/postgres-pool.js";
import { startPipelineWorker } from "../pipeline/worker.js";
import { resolveInferenceEffectiveEnv } from "../policy/manifest.js";
import { Effect } from "effect";

function parseTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export type InferenceServeOptions = {
  port?: number;
  host?: string;
  env?: NodeJS.ProcessEnv;
};

async function runInferenceServeImpl(options: InferenceServeOptions = {}): Promise<number> {
  const env = resolveInferenceEffectiveEnv(options.env ?? process.env);
  // ObservedInferenceGateway appends WORM before local-only. When entries are required a
  // failed start stops the server; otherwise it is reported and the server runs.
  if (isWormEnabled(env) || isWormRequired(env)) {
    const boot = bootProcessWormFromEnvEffect(env, {
      orgCrypto: {
        env,
        hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(env),
      },
    });
    await Effect.runPromise(
      isWormRequired(env)
        ? boot
        : boot.pipe(
            Effect.catch((err) =>
              Effect.sync(() => {
                console.error(`[clawql-inference] audit trail did not start: ${err.reason}`);
                return null;
              })
            )
          )
    );
  }
  registerInferencePoolShutdownHooks();
  await maybeInitInferenceOtelTracing(env);
  const gateway = await createInferenceGatewayAsync({ env });
  const { port, host, tls } = await runInferenceHttpServer({
    gateway,
    env,
    port: options.port,
    host: options.host,
  });
  const scheme = tls ? "https" : "http";
  console.log(`clawql-inference listening on ${scheme}://${host}:${port}`);
  console.log("  GET  /healthz");
  console.log("  GET  /v1/models");
  console.log("  POST /v1/chat/completions  (OpenAI-compatible; supports stream: true)");
  if (parseTruthy(env.CLAWQL_INFERENCE_PIPELINE_WORKER)) {
    startPipelineWorker({ env });
    console.log("  pipeline worker: enabled");
  }
  return 0;
}

export function runInferenceServeEffect(
  options: InferenceServeOptions = {}
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runInferenceServeImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runInferenceServeEffect} for Effect callers. */
export async function runInferenceServe(options: InferenceServeOptions = {}): Promise<number> {
  return Effect.runPromise(runInferenceServeEffect(options));
}
