import { Effect } from "effect";

import {
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import {
  AUTOMATION_SUBS,
  INBOUND_WEBHOOKS,
  SCHEDULES,
  WATCHED_SOURCES,
} from "@/lib/managed/fixtures-ops";

export type ManagedAutomationsBundle = {
  readonly automations: readonly (typeof AUTOMATION_SUBS)[number][];
  readonly watched: readonly (typeof WATCHED_SOURCES)[number][];
  readonly webhooks: readonly (typeof INBOUND_WEBHOOKS)[number][];
  readonly schedules: readonly (typeof SCHEDULES)[number][];
};

const FIXTURE_AUTOMATIONS: ManagedAutomationsBundle = {
  automations: [...AUTOMATION_SUBS],
  watched: [...WATCHED_SOURCES],
  webhooks: [...INBOUND_WEBHOOKS],
  schedules: [...SCHEDULES],
};

const EMPTY_AUTOMATIONS: ManagedAutomationsBundle = {
  automations: [],
  watched: [],
  webhooks: [],
  schedules: [],
};

export const listManagedAutomationsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Effect.Effect<ManagedAutomationsBundle & { readonly source: "live" | "fixture" }> => {
  const env = input.env ?? process.env;
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: FIXTURE_AUTOMATIONS,
    empty: EMPTY_AUTOMATIONS,
    env,
    isLiveUseful: (b) =>
      b.automations.length > 0 ||
      b.watched.length > 0 ||
      b.webhooks.length > 0 ||
      b.schedules.length > 0,
    // Fixtures removed for live orgs — empty state until an automations backend exists.
    live: Effect.succeed(EMPTY_AUTOMATIONS),
  }).pipe(Effect.map(({ data, source }) => ({ ...data, source })));
};
