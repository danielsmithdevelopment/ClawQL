import { Effect } from "effect";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("lists org vault notes on live (no Acme fixtures)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-live-"));
    const noteDir = join(home, "orgs", "org_live", "Memory");
    await mkdir(noteDir, { recursive: true });
    await writeFile(
      join(noteDir, "pricing.md"),
      "# Vendor pricing\n\nEscrow held at ten percent.\n",
      "utf8",
    );
    await writeFile(
      join(noteDir, "tainted.md"),
      [
        "---",
        'ifc_labels: ["source:untrusted-web"]',
        'tags: ["clawql-tainted"]',
        "---",
        "# Web scrap",
        "",
        "Untrusted ingest.",
        "",
      ].join("\n"),
      "utf8",
    );
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const listed = await Effect.runPromise(
      listManagedMemoryEffect({ query: "escrow", orgId: "org_live", env }),
    );
    expect(listed.source).toBe("live");
    expect(listed.capped).toBe(false);
    expect(listed.capMessage).toBeNull();
    expect(listed.results).toHaveLength(1);
    expect(listed.results[0]?.id).toBe("Memory/pricing.md");
    expect(listed.results[0]?.title).toBe("Vendor pricing");
    expect(listed.results[0]?.labels).toEqual([]);
    expect(JSON.stringify(listed.results)).not.toMatch(/Northwind|Acme|ct_4471/i);

    const tainted = await Effect.runPromise(
      listManagedMemoryEffect({ query: "untrusted", orgId: "org_live", env }),
    );
    expect(tainted.results).toHaveLength(1);
    expect(tainted.results[0]?.badge).toBe("Tainted");
    expect(tainted.results[0]?.labels).toEqual(
      expect.arrayContaining(["source:untrusted-web", "clawql-tainted"]),
    );

    const empty = await Effect.runPromise(
      listManagedMemoryEffect({ orgId: "org_empty", env }),
    );
    expect(empty.source).toBe("live");
    expect(empty.results).toEqual([]);
    expect(empty.capped).toBe(false);
  });

  it("returns empty sessions/skills for live empty orgs", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-sess-empty-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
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
