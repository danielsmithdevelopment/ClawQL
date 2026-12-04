import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import {
  buildProvidersLock,
  type ProvidersLockFile,
  type ProvidersVerifyResult,
  verifyProvidersLock,
} from "../digest.js";
import { resolveProvidersLockPath, resolveProvidersRoot } from "../paths.js";

export class ProvidersDigestService extends Context.Service<
  ProvidersDigestService,
  {
    readonly resolveRoot: () => Effect.Effect<string>;
    readonly loadLock: (lockPath?: string) => Effect.Effect<ProvidersLockFile, Error>;
    readonly buildLock: (providersRoot?: string) => Effect.Effect<ProvidersLockFile>;
    readonly verify: (options?: {
      providersRoot?: string;
      lockPath?: string;
      lock?: ProvidersLockFile;
    }) => Effect.Effect<ProvidersVerifyResult, Error>;
  }
>()("clawql/ProvidersDigestService") {}

export const ProvidersDigestServiceLive = Layer.succeed(
  ProvidersDigestService,
  ProvidersDigestService.of({
    resolveRoot: () => Effect.sync(() => resolveProvidersRoot()),
    loadLock: (lockPath) =>
      Effect.try({
        try: () => {
          const path = lockPath ?? resolveProvidersLockPath();
          return JSON.parse(readFileSync(path, "utf8")) as ProvidersLockFile;
        },
        catch: (e) => (e instanceof Error ? e : new Error(`loadLock failed: ${String(e)}`)),
      }),
    buildLock: (providersRoot) =>
      Effect.sync(() => {
        const root = providersRoot ?? resolveProvidersRoot();
        return buildProvidersLock(join(root, "providers"));
      }),
    verify: (options = {}) =>
      Effect.gen(function* () {
        const root = options.providersRoot ?? resolveProvidersRoot();
        const lock =
          options.lock ??
          (yield* Effect.try({
            try: () => {
              const path = options.lockPath ?? resolveProvidersLockPath();
              return JSON.parse(readFileSync(path, "utf8")) as ProvidersLockFile;
            },
            catch: (e) =>
              e instanceof Error ? e : new Error(`verify loadLock failed: ${String(e)}`),
          }));
        return verifyProvidersLock(join(root, "providers"), lock);
      }),
  })
);

export function runProvidersDigestEffect<A, E>(
  program: Effect.Effect<A, E, ProvidersDigestService>
): Promise<A> {
  return Effect.runPromise(program.pipe(Effect.provide(ProvidersDigestServiceLive)));
}
