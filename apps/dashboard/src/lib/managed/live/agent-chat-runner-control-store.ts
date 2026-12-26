/**
 * Persist runner control.invoke responses until the console picks them up.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type ControlResultRow = {
  readonly requestId: string;
  readonly at: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly payloadJson: string | null;
};

type ControlResultsFile = {
  readonly results: Record<string, ControlResultRow>;
};

const controlResultsPathEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "runner-channel", input.runnerId, "control-results.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

export const rememberRunnerControlResultEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly row: ControlResultRow;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (!input.runnerId.trim()) return;
    const path = yield* controlResultsPathEffect(input);
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current: Record<string, unknown> | null) => {
          const file = (current ?? { results: {} }) as ControlResultsFile;
          const results = { ...file.results, [input.row.requestId]: input.row };
          const keys = Object.keys(results);
          if (keys.length > 200) {
            for (const old of keys.slice(0, keys.length - 200)) delete results[old];
          }
          return { results };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const readControlResultEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly requestId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ControlResultRow | null, Error> =>
  Effect.gen(function* () {
    const path = yield* controlResultsPathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await readJsonObjectFile(path);
        } catch {
          return null;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!raw || typeof raw !== "object") return null;
    const file = raw as ControlResultsFile;
    return file.results?.[input.requestId] ?? null;
  });