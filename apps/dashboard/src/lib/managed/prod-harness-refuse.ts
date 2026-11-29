/**
 * V1 / audit 8.01 — production managed console must never honor harness / mock flags.
 * One of CLAWQL_E2E_HARNESS, CLAWQL_MANAGED_AUTH_MOCK, or CLAWQL_DESKTOP_MANAGED_FIXTURE
 * would otherwise enable mock auth and accept the plain string `e2e-passkey`.
 */
import { Context, Data, Effect, Layer } from "effect";

import { isManagedConsole } from "@/lib/console-surface";

export const PROD_MANAGED_HARNESS_FLAGS = [
  "CLAWQL_E2E_HARNESS",
  "CLAWQL_MANAGED_AUTH_MOCK",
  "CLAWQL_DESKTOP_MANAGED_FIXTURE",
] as const;

export type ProdManagedHarnessFlag = (typeof PROD_MANAGED_HARNESS_FLAGS)[number];

export class ProdManagedHarnessRefuseError extends Data.TaggedError(
  "ProdManagedHarnessRefuseError"
)<{
  readonly flag: ProdManagedHarnessFlag;
  readonly message: string;
}> {}

function envTruthy(v: string | undefined): boolean {
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t === "1" || t === "true" || t === "yes" || t === "on";
}

function flagSet(env: NodeJS.ProcessEnv, name: ProdManagedHarnessFlag): boolean {
  if (name === "CLAWQL_E2E_HARNESS") return env.CLAWQL_E2E_HARNESS === "1";
  return envTruthy(env[name]);
}

/** True when NODE_ENV is production and the console surface is managed. */
export function isProdManagedConsole(env: NodeJS.ProcessEnv = process.env): boolean {
  const isProd = (env.NODE_ENV ?? process.env.NODE_ENV) === "production";
  return isProd && isManagedConsole(env);
}

/**
 * List harness / mock flags that are set under a production managed console.
 * Empty when not production-managed or when none of the flags are set.
 */
export function listProdManagedHarnessFlags(
  env: NodeJS.ProcessEnv = process.env
): readonly ProdManagedHarnessFlag[] {
  if (!isProdManagedConsole(env)) return [];
  return PROD_MANAGED_HARNESS_FLAGS.filter((name) => flagSet(env, name));
}

export const assertNoProdManagedHarnessFlagsEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, ProdManagedHarnessRefuseError> =>
  Effect.gen(function* () {
    const set = listProdManagedHarnessFlags(env);
    if (set.length === 0) return;
    const flag = set[0]!;
    yield* Effect.fail(
      new ProdManagedHarnessRefuseError({
        flag,
        message:
          `Managed production console refuses ${flag} (V1 / audit 8.01). ` +
          `Unset ${set.join(", ")} — harness and mock auth are non-production only.`,
      })
    );
  });

/**
 * Host boundary for Next.js `instrumentation` / boot. Throws so the process
 * never serves with mock / e2e-passkey enabled under production managed.
 */
export function assertNoProdManagedHarnessFlagsSync(env: NodeJS.ProcessEnv = process.env): void {
  Effect.runSync(
    assertNoProdManagedHarnessFlagsEffect(env).pipe(
      Effect.catchTag("ProdManagedHarnessRefuseError", (e) => Effect.die(new Error(e.message)))
    )
  );
}

export class ProdManagedHarnessRefuseService extends Context.Service<
  ProdManagedHarnessRefuseService,
  {
    readonly assert: (
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<void, ProdManagedHarnessRefuseError>;
  }
>()("clawql/ProdManagedHarnessRefuseService") {}

export const ProdManagedHarnessRefuseServiceLive = Layer.succeed(
  ProdManagedHarnessRefuseService,
  ProdManagedHarnessRefuseService.of({
    assert: (env) => assertNoProdManagedHarnessFlagsEffect(env),
  })
);
