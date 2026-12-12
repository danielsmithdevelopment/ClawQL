import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { getManagedMemoryEffect, listManagedMemoryEffect } from "./memory";
import { listManagedSessionsEffect } from "./sessions";
import { listManagedSkillsEffect } from "./skills";

describe("managed memory/sessions/skills", () => {
  it("filters memory by query and kind in fixture mode", async () => {
    const env = { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" };
    const listed = await Effect.runPromise(
      listManagedMemoryEffect({ query: "northwind", kind: "ENTITY", env }),
    );
    expect(listed.source).toBe("fixture");
    expect(listed.results.some((r) => r.id === "ct_4471")).toBe(true);
    const detail = await Effect.runPromise(getManagedMemoryEffect("ct_4471", { env }));
    expect(detail.result?.title).toMatch(/Northwind/);
    expect(detail.fields.length).toBeGreaterThan(0);
  });

  it("returns empty memory/sessions/skills for live empty orgs", async () => {
    const env = { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "live" };
    const listed = await Effect.runPromise(listManagedMemoryEffect({ env }));
    expect(listed.source).toBe("live");
    expect(listed.results).toEqual([]);
    const sessions = await Effect.runPromise(listManagedSessionsEffect({ env }));
    expect(sessions.source).toBe("live");
    expect(sessions.sessions).toEqual([]);
    const skills = await Effect.runPromise(listManagedSkillsEffect({ env }));
    expect(skills.source).toBe("live");
    expect(skills.active).toEqual([]);
    expect(skills.proposed).toEqual([]);
  });

  it("lists sessions and skills in fixture mode", async () => {
    const env = { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" };
    const sessions = await Effect.runPromise(listManagedSessionsEffect({ env }));
    expect(sessions.sessions.some((s) => s.id === "sess_7f2a91c4")).toBe(true);
    const skills = await Effect.runPromise(listManagedSkillsEffect({ env }));
    expect(skills.proposed.some((s) => s.id === "contract-redline-check")).toBe(true);
    expect(skills.active.some((s) => s.id === "standup-digest")).toBe(true);
  });
});
