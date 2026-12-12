import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertNoBannedFixtureLeaks,
  BANNED_FIXTURE_STRINGS,
  EMPTY_ORG_SESSION,
  findBannedFixtureLeaks,
  formatBannedFixtureLeaks,
} from "./anti-demo-fixture-strings";
import { resolveWithFallbackEffect } from "./data-source";

describe("anti-demo fixture string gate", () => {
  it("lists the launch-blocker markers (Acme, Northwind, 4242, acme.example, …)", () => {
    const ids = BANNED_FIXTURE_STRINGS.map((b) => b.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "acme",
        "northwind",
        "acme-example-domain",
        "visa-4242",
        "dana-reyes-fixture",
        "org-acme",
        "cqk-fixture",
      ]),
    );
  });

  it("empty org session has no banned markers", () => {
    const blob = JSON.stringify(EMPTY_ORG_SESSION);
    expect(findBannedFixtureLeaks(blob)).toEqual([]);
    expect(EMPTY_ORG_SESSION.orgName).toBe("New Organization");
    expect(EMPTY_ORG_SESSION.email).not.toMatch(/acme/i);
  });

  it("flags Acme / Northwind / acme.example / 4242 fixture copy", () => {
    const sample = [
      "Welcome to Acme Robotics",
      "Northwind Partners renews Q4",
      "dana@acme.example",
      "Visa ending 4242, expires 08/28",
      "card 4242 4242 4242 4242",
      "cqk_fixture_legal_ops",
      "org_acme_robotics",
      "Dana Reyes",
    ].join("\n");
    const hits = findBannedFixtureLeaks(sample);
    const ids = new Set(hits.map((h) => h.id));
    expect(ids.has("acme")).toBe(true);
    expect(ids.has("northwind")).toBe(true);
    expect(ids.has("acme-example-domain")).toBe(true);
    expect(ids.has("visa-4242")).toBe(true);
    expect(ids.has("cqk-fixture")).toBe(true);
    expect(ids.has("org-acme")).toBe(true);
    expect(ids.has("dana-reyes-fixture")).toBe(true);
  });

  it("does not flag benign empty-org / product copy", () => {
    const clean = [
      "New Organization",
      "Welcome back, Empty",
      "No usage data yet.",
      "example.com documentation",
      "invoice #42421",
      "Team plan",
    ].join("\n");
    expect(findBannedFixtureLeaks(clean)).toEqual([]);
  });

  it("assertNoBannedFixtureLeaks throws a useful message", () => {
    expect(() => assertNoBannedFixtureLeaks("Acme Robotics", "/")).toThrow(/Demo\/fixture data leaked/);
    expect(formatBannedFixtureLeaks(findBannedFixtureLeaks("Northwind"), "/memory")).toMatch(
      /Northwind/,
    );
  });
});

describe("production empty-org live payloads (no fixture fallback)", () => {
  const prevNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  });

  it("auto→live empty payload under NODE_ENV=production has no banned strings", async () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_DATA_SOURCE: "auto",
    };
    // Harness must stay off so production refuses Acme fixture fallback.
    delete env.CLAWQL_E2E_HARNESS;

    type Row = { readonly title: string; readonly body: string };
    const empty: Row[] = [];
    const fixture: Row[] = [
      { title: "Northwind MSA", body: "dana@acme.example Acme Robotics 4242" },
    ];

    const resolved = await Effect.runPromise(
      resolveWithFallbackEffect({
        source: "auto",
        live: Effect.succeed(empty),
        fixture,
        empty,
        isLiveUseful: (rows) => rows.length > 0,
        env,
      }),
    );

    expect(resolved.source).toBe("live");
    expect(resolved.data).toEqual([]);
    expect(findBannedFixtureLeaks(JSON.stringify(resolved.data))).toEqual([]);
  });
});
