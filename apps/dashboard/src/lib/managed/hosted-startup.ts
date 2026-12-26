/**
 * Hosted console boot checks. Fail closed before serving traffic.
 */
import { assertOutOfBandErasureTombstonesPathEffect } from "clawql-core";
import { Data, Effect } from "effect";

import { envTruthy, isHostedMultiTenant } from "@/lib/managed/hosted-mode";

export class HostedConsoleStartupError extends Data.TaggedError("HostedConsoleStartupError")<{
  readonly setting: string;
  readonly message: string;
}> {}

export const assertHostedConsoleStartupEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, HostedConsoleStartupError> =>
  Effect.gen(function* () {
    if (envTruthy(env.CLAWQL_HOSTED_BILLING) && !isHostedMultiTenant(env)) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_HOSTED_BILLING",
          message:
            "CLAWQL_HOSTED_BILLING=1 requires CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }
    if (!isHostedMultiTenant(env)) return;
    if (!env.CLAWQL_CONSOLE_ORIGIN?.trim()) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_CONSOLE_ORIGIN",
          message:
            "CLAWQL_CONSOLE_ORIGIN is required when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }
    if (!env.CLAWQL_PASSKEY_RP_ID?.trim()) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_PASSKEY_RP_ID",
          message:
            "CLAWQL_PASSKEY_RP_ID is required when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }
    yield* assertOutOfBandErasureTombstonesPathEffect(env).pipe(
      Effect.mapError(
        (err) =>
          new HostedConsoleStartupError({
            setting: "CLAWQL_ERASURE_TOMBSTONES_PATH",
            message: err.reason,
          })
      )
    );
  });

export function assertHostedConsoleStartup(env: NodeJS.ProcessEnv = process.env): void {
  Effect.runSync(
    assertHostedConsoleStartupEffect(env).pipe(
      Effect.catchTag("HostedConsoleStartupError", (e) => Effect.die(new Error(e.message)))
    )
  );
}
