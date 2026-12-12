import { Effect } from "effect";

import {
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import {
  SKILLS,
  SKILLS_ACTIVE,
  SKILLS_PROPOSED,
  SKILLS_RETIRED,
} from "@/lib/managed/fixtures-ops";

export type ManagedProposedSkill = (typeof SKILLS_PROPOSED)[number];
export type ManagedActiveSkill = (typeof SKILLS_ACTIVE)[number];
export type ManagedSkillItem = (typeof SKILLS)[number];
export type ManagedRetiredSkill = (typeof SKILLS_RETIRED)[number];

export type ManagedSkillsBundle = {
  readonly proposed: readonly ManagedProposedSkill[];
  readonly active: readonly ManagedActiveSkill[];
  readonly retired: readonly ManagedRetiredSkill[];
  readonly proving: readonly ManagedSkillItem[];
  readonly all: readonly ManagedSkillItem[];
};

const FIXTURE_SKILLS: ManagedSkillsBundle = {
  proposed: SKILLS_PROPOSED,
  active: SKILLS_ACTIVE,
  retired: SKILLS_RETIRED,
  proving: SKILLS.filter((s) => s.stage === "proving"),
  all: SKILLS,
};

const EMPTY_SKILLS: ManagedSkillsBundle = {
  proposed: [],
  active: [],
  retired: [],
  proving: [],
  all: [],
};

export const listManagedSkillsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Effect.Effect<ManagedSkillsBundle & { readonly source: "live" | "fixture" }> => {
  const env = input.env ?? process.env;
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: FIXTURE_SKILLS,
    empty: EMPTY_SKILLS,
    env,
    isLiveUseful: (b) => b.all.length > 0 || b.proposed.length > 0 || b.active.length > 0,
    // Fixtures removed — empty state until a skills registry backend exists.
    live: Effect.succeed(EMPTY_SKILLS),
  }).pipe(Effect.map(({ data, source }) => ({ ...data, source })));
};
