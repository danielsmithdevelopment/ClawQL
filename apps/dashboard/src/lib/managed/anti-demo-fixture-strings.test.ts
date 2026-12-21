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
  it("derives banned markers from fixtures.ts / fixtures-ops.ts (ids, brands, emails)", () => {
    expect(BANNED_FIXTURE_STRINGS.length).toBeGreaterThan(20);
    const blob = BANNED_FIXTURE_STRINGS.map((b) => `${b.id}\n${b.note}\n${b.pattern.source}`).join(
      "\n"
    );
    // Distinctive fixture ids must be present — not only a short hand brand list.
    expect(blob).toMatch(/sess_7f2a91c4/i);
    expect(blob).toMatch(/ct_4471/i);
    expect(blob).toMatch(/Acme/i);
    expect(blob).toMatch(/Northwind/i);
    expect(blob).toMatch(/acme\.example/i);
    expect(blob).toMatch(/4242/);
    expect(blob).toMatch(/Dana Reyes/i);
  });

  it("empty org session has no banned markers", () => {
    const blob = JSON.stringify(EMPTY_ORG_SESSION);
    expect(findBannedFixtureLeaks(blob)).toEqual([]);
    expect(EMPTY_ORG_SESSION.orgName).toBe("New Organization");
    expect(EMPTY_ORG_SESSION.email).not.toMatch(/acme/i);
  });

  it("flags Acme / Northwind / acme.example / 4242 / fixture ids from derived list", () => {
    const sample = [
      "Welcome to Acme Robotics",
      "Northwind Partners renews Q4",
      "dana@acme.example",
      "Visa ending 4242, expires 08/28",
      "card 4242 4242 4242 4242",
      "cqk_fixture_legal_ops",
      "org_acme_robotics",
      "Dana Reyes",
      "sess_7f2a91c4",
      "ct_4471",
    ].join("\n");
    const hits = findBannedFixtureLeaks(sample);
    const matchText = hits.map((h) => h.match).join("\n");
    expect(matchText).toMatch(/Acme/i);
    expect(matchText).toMatch(/Northwind/i);
    expect(matchText).toMatch(/acme\.example/i);
    expect(matchText).toMatch(/4242/);
    expect(matchText).toMatch(/Dana Reyes/i);
    expect(matchText).toMatch(/sess_7f2a91c4/i);
    expect(matchText).toMatch(/ct_4471/i);
  });

  it("does not flag benign empty-org / product copy", () => {
    const clean = [
      "New Organization",
      "Welcome back, Empty",
      "No usage data yet.",
      "example.com documentation",
      "invoice #42421",
      "Team plan",
      "Agent Chat, Sessions, Review, Memory, Devices, Audit, Connections, Team, Settings, Usage",
      "A self-authenticating agent such as Claude Code signs in with its own login.",
    ].join("\n");
    expect(findBannedFixtureLeaks(clean)).toEqual([]);
  });

  it("still flags a fixture session that names Claude Code beside a demo persona", () => {
    const hits = findBannedFixtureLeaks("Claude Code, Priya Shah, started 09:22");
    expect(hits.map((hit) => hit.match).join("\n")).toMatch(/Priya Shah/);
    expect(hits.map((hit) => hit.match).join("\n")).toMatch(/Claude Code/);
  });

  it("flags the fixtures-ops client row that names Claude Code with no persona", () => {
    const hits = findBannedFixtureLeaks("Claude Code legal-ops, research 41");
    expect(hits.map((hit) => hit.match).join("\n")).toMatch(/Claude Code/);
  });

  it("does not flag the live Agent Chat provider label", () => {
    const probe = [
      "Claude Code",
      '<button data-testid="agent-chat-provider"><span>Claude Code</span></button>',
      '<div data-testid="agent-chat-provider-option-claude">Claude Code</div>',
    ].join("\n");
    expect(findBannedFixtureLeaks(probe)).toEqual([]);
  });

  it("still flags a bare Claude Code client cell when the picker is absent", () => {
    const hits = findBannedFixtureLeaks("Claude Code");
    expect(hits.map((hit) => hit.match).join("\n")).toMatch(/Claude Code/);
  });

  it("flags dishonest plan Included claims for nav-hidden shells", () => {
    const hits = findBannedFixtureLeaks(
      "Included: Gateway, Review, Audit, Memory, Skills, Automations"
    );
    expect(hits.map((h) => h.id)).toContain("plan-included-nav-hidden-shells");
  });

  it("assertNoBannedFixtureLeaks throws a useful message", () => {
    expect(() => assertNoBannedFixtureLeaks("Acme Robotics", "/")).toThrow(
      /Demo\/fixture data leaked/
    );
    expect(formatBannedFixtureLeaks(findBannedFixtureLeaks("Northwind"), "/memory")).toMatch(
      /Northwind/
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
      })
    );

    expect(resolved.source).toBe("live");
    expect(resolved.data).toEqual([]);
    expect(findBannedFixtureLeaks(JSON.stringify(resolved.data))).toEqual([]);
  });
});
