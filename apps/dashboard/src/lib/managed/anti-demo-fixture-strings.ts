/**
 * Banned Acme / Northwind fixture markers for the production empty-org gate.
 * Catalog E2E (~202 scenarios) runs against the Acme fixture world and cannot
 * catch demo-data leaks on a fresh managed console. This list is the launch
 * blocker: empty new org + NODE_ENV=production must not render these strings.
 *
 * Keep patterns specific enough to avoid false positives on generic UI copy
 * (e.g. bare "example.com" is not banned — `acme.example` is).
 */

/** Empty-org session shape used by the anti-demo harness (never Acme). */
export const EMPTY_ORG_SESSION = {
  mode: "supabase" as const,
  userId: "user_empty_org_owner",
  email: "owner@neworg.test",
  displayName: "Empty Org Owner",
  role: "Org admin",
  initials: "EO",
  orgId: "org_empty_new",
  orgName: "New Organization",
  planLabel: "Free plan",
} as const;

/**
 * Literal / regex markers that must not appear in managed console HTML for an
 * empty production org. Case-insensitive matching unless noted.
 */
export const BANNED_FIXTURE_STRINGS: readonly {
  readonly id: string;
  readonly pattern: RegExp;
  readonly note: string;
}[] = [
  {
    id: "acme",
    pattern: /\bAcme\b/i,
    note: "Acme Robotics fixture org / workspace copy",
  },
  {
    id: "northwind",
    pattern: /\bNorthwind\b/i,
    note: "Northwind MSA / CRM fixture counterparty",
  },
  {
    id: "acme-example-domain",
    pattern: /acme\.example/i,
    note: "Fixture emails and hosts (@acme.example, crm.acme.example)",
  },
  {
    id: "visa-4242",
    // Stripe test PAN fragment / "ending 4242" payment fixture — not any 4242.
    pattern: /(?:4242[\s-]*){3}4242|ending\s+4242|Visa\s+ending\s+4242/i,
    note: "Stripe test card 4242… / payment fixture",
  },
  {
    id: "dana-reyes-fixture",
    pattern: /\bDana\s+Reyes\b/i,
    note: "Acme fixture owner persona",
  },
  {
    id: "org-acme",
    pattern: /\borg_acme(?:_robotics)?\b/i,
    note: "Fixture org id",
  },
  {
    id: "cqk-fixture",
    pattern: /\bcqk_fixture_/i,
    note: "Harness fixture API key prefixes",
  },
] as const;

export type BannedFixtureHit = {
  readonly id: string;
  readonly note: string;
  readonly match: string;
  readonly index: number;
};

/** Scan visible / HTML text for banned fixture markers. */
export function findBannedFixtureLeaks(text: string): readonly BannedFixtureHit[] {
  const hits: BannedFixtureHit[] = [];
  for (const ban of BANNED_FIXTURE_STRINGS) {
    const re = new RegExp(ban.pattern.source, ban.pattern.flags.includes("g") ? ban.pattern.flags : `${ban.pattern.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      hits.push({
        id: ban.id,
        note: ban.note,
        match: m[0],
        index: m.index,
      });
      // Avoid zero-length infinite loops
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return hits;
}

/** Human-readable failure message for Playwright / vitest asserts. */
export function formatBannedFixtureLeaks(
  hits: readonly BannedFixtureHit[],
  context?: string,
): string {
  if (hits.length === 0) return "";
  const lines = hits.slice(0, 12).map(
    (h) => `  - [${h.id}] "${h.match}" @${h.index} (${h.note})`,
  );
  const more = hits.length > 12 ? `\n  …and ${hits.length - 12} more` : "";
  const where = context ? ` on ${context}` : "";
  return `Demo/fixture data leaked${where} (empty production org must not render Acme/Northwind/4242/acme.example):\n${lines.join("\n")}${more}`;
}

export function assertNoBannedFixtureLeaks(text: string, context?: string): void {
  const hits = findBannedFixtureLeaks(text);
  if (hits.length === 0) return;
  throw new Error(formatBannedFixtureLeaks(hits, context));
}
