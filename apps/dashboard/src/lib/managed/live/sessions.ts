import { Effect } from "effect";

import {
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import { SESSIONS } from "@/lib/managed/fixtures-ops";

export type ManagedSessionRow = (typeof SESSIONS)[number];

export const listManagedSessionsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Effect.Effect<{
  readonly sessions: readonly ManagedSessionRow[];
  readonly source: "live" | "fixture";
}> => {
  const env = input.env ?? process.env;
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: [...SESSIONS],
    empty: [],
    env,
    isLiveUseful: (rows) => rows.length > 0,
    // Session transcript store is not wired yet — empty for new orgs (never Acme).
    live: Effect.succeed([] as ManagedSessionRow[]),
  }).pipe(Effect.map(({ data, source }) => ({ sessions: data, source })));
};
