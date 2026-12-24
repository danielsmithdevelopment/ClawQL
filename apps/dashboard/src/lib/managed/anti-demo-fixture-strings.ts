/**
 * Banned Acme / Northwind fixture markers for the production empty-org gate.
 * Catalog E2E (~202 scenarios) runs against the Acme fixture world and cannot
 * catch demo-data leaks on a fresh managed console.
 *
 * The banned list is **derived at module load** from distinctive string values
 * in `fixtures.ts` + `fixtures-ops.ts` (ids like `sess_7f2a91c4` / `ct_4471`,
 * `@acme.example` emails, hosts, Title-Case persona/org names, card copy) —
 * not a short hand-maintained pattern list.
 */
import * as Fixtures from "@/lib/managed/fixtures";
import * as FixturesOps from "@/lib/managed/fixtures-ops";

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

function collectStrings(value: unknown, out: Set<string>, seen: Set<unknown>): void {
  if (value == null) return;
  if (typeof value === "string") {
    if (value.length > 0) out.add(value);
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen);
    return;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    collectStrings(child, out, seen);
  }
}

/** Whole fixture field values that are themselves distinctive demo markers. */
function isDistinctiveWholeValue(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 4 || s.length > 100) return false;
  // Fixture ids with digits (sess_7f2a91c4, ct_4471, wrm_4912, doc_amend2, …)
  if (/^[a-z][a-z0-9]*_[a-z0-9]*\d[a-z0-9]*$/i.test(s)) return true;
  if (/^cqk_fixture_/i.test(s) || /^org_acme/i.test(s)) return true;
  if (/@/.test(s) && /\.example\b/i.test(s)) return true;
  if (/acme\.(?:example|cloud)/i.test(s)) return true;
  if (/4242/.test(s) && /visa|ending|card|(?:\d{4}[\s-]*){3}\d{4}/i.test(s)) return true;
  // Exact multi-word Title Case persona / org / counterparty names
  if (/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+$/.test(s)) return true;
  return false;
}

/**
 * Pull id / email / host / card / demo-brand tokens out of longer fixture copy
 * so leaks of embedded markers still fail the gate.
 */
function extractEmbeddedMarkers(raw: string): readonly string[] {
  const found: string[] = [];
  for (const m of raw.matchAll(/\b[a-z][a-z0-9]*_[a-z0-9]*\d[a-z0-9]*\b/gi)) {
    found.push(m[0]);
  }
  for (const m of raw.matchAll(/\bcqk_fixture_[a-z0-9_]+\b/gi)) {
    found.push(m[0]);
  }
  for (const m of raw.matchAll(/\borg_acme(?:_robotics)?\b/gi)) {
    found.push(m[0]);
  }
  for (const m of raw.matchAll(/\b[^\s"'<>]+@[^\s"'<>]*\.example\b/gi)) {
    found.push(m[0]);
  }
  for (const m of raw.matchAll(/\b(?:[a-z0-9-]+\.)*acme\.(?:example|cloud\.ontologiql\.com)\b/gi)) {
    found.push(m[0]);
  }
  for (const m of raw.matchAll(/(?:4242[\s-]*){3}4242/g)) {
    found.push(m[0]);
  }
  for (const m of raw.matchAll(/\bVisa\s+ending\s+4242\b/gi)) {
    found.push(m[0]);
  }
  // Demo brands present in fixture prose (derived from occurrence, not a fixed roster)
  if (/\bAcme\b/.test(raw)) found.push("Acme");
  if (/\bNorthwind\b/.test(raw)) found.push("Northwind");
  return found;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function markerToBan(marker: string): { id: string; pattern: RegExp; note: string } {
  const id = marker
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  // Word-ish markers: keep word boundaries when the marker is a single token.
  const wordish = /^[A-Za-z][A-Za-z0-9_-]*$/.test(marker);
  const source = wordish ? `\\b${escapeRegExp(marker)}\\b` : escapeRegExp(marker);
  return {
    id: id || "fixture-marker",
    pattern: new RegExp(source, "i"),
    note: `Derived from fixtures.ts / fixtures-ops.ts (${marker})`,
  };
}

function deriveBannedFixtureStrings(): readonly {
  readonly id: string;
  readonly pattern: RegExp;
  readonly note: string;
}[] {
  const values = new Set<string>();
  const seen = new Set<unknown>();
  collectStrings(Fixtures, values, seen);
  collectStrings(FixturesOps, values, seen);

  const markers = new Set<string>();
  for (const value of values) {
    if (isDistinctiveWholeValue(value)) markers.add(value.trim());
    for (const embedded of extractEmbeddedMarkers(value)) {
      markers.add(embedded);
    }
  }

  // Stable order for snapshots / expect.arrayContaining
  const sorted = [...markers].sort((a, b) => a.localeCompare(b));
  return sorted.map(markerToBan);
}

/**
 * Launch-honesty bans (not derived from Acme fixtures): empty-org Usage plan
 * must not claim nav-hidden shells as included entitlements.
 * See docs/release/console-live-empty-org-honesty.md + MANAGED_NAV_HIDDEN_UNTIL_READY.
 * Memory is launch-ready (read-only vault); the ban targets the old dishonest
 * Gateway+Skills+Automations bundle string.
 */
const LAUNCH_HONESTY_BANS: readonly {
  readonly id: string;
  readonly pattern: RegExp;
  readonly note: string;
}[] = [
  {
    id: "plan-included-nav-hidden-shells",
    pattern: /Gateway,\s*Review,\s*Audit,\s*Memory,\s*Skills,\s*Automations/i,
    note: "Usage plan Included must not claim Gateway/Skills/Automations shell bundle",
  },
];

/**
 * Literal / regex markers that must not appear in managed console HTML for an
 * empty production org. Case-insensitive matching unless noted.
 */
export const BANNED_FIXTURE_STRINGS: readonly {
  readonly id: string;
  readonly pattern: RegExp;
  readonly note: string;
}[] = [...deriveBannedFixtureStrings(), ...LAUNCH_HONESTY_BANS];

export type BannedFixtureHit = {
  readonly id: string;
  readonly note: string;
  readonly match: string;
  readonly index: number;
};

/**
 * Live product copy may name Claude Code. Those phrases are not fixture rows.
 * Any other Claude Code occurrence stays banned, including the fixtures-ops
 * client row that has no persona beside it.
 */
const LIVE_CLAUDE_CODE_PHRASES = [
  "A self-authenticating agent such as Claude Code signs in with its own login.",
  "as Claude Code signs in with its own login; this setting does not cover that login.",
  "Claude Code keeps its own login.",
] as const;

function maskLiveClaudeCodeLabels(text: string): string {
  let masked = text;
  for (const phrase of LIVE_CLAUDE_CODE_PHRASES) {
    masked = masked.split(phrase).join(" ".repeat(phrase.length));
  }
  masked = masked.replace(
    /data-testid="agent-chat-provider(?:-option-claude)?"[\s\S]{0,500}?Claude Code(?: — unavailable)?/g,
    (chunk) => chunk.replace(/Claude Code(?: — unavailable)?/g, (label) => " ".repeat(label.length))
  );
  // The picker trigger and its options also appear in visible text. A line that
  // is only the live label is masked only when that picker is on the page.
  // Fixture HTML for the same words stays in the probe and still matches.
  if (text.includes('data-testid="agent-chat-provider"')) {
    masked = masked.replace(/^Claude Code(?: — unavailable)?$/gm, (label) =>
      " ".repeat(label.length)
    );
  }
  return masked;
}

/** Scan visible / HTML text for banned fixture markers. */
export function findBannedFixtureLeaks(text: string): readonly BannedFixtureHit[] {
  const hits: BannedFixtureHit[] = [];
  const probe = maskLiveClaudeCodeLabels(text);
  for (const ban of BANNED_FIXTURE_STRINGS) {
    const re = new RegExp(
      ban.pattern.source,
      ban.pattern.flags.includes("g") ? ban.pattern.flags : `${ban.pattern.flags}g`
    );
    let m: RegExpExecArray | null;
    while ((m = re.exec(probe)) !== null) {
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
  context?: string
): string {
  if (hits.length === 0) return "";
  const lines = hits.slice(0, 12).map((h) => `  - [${h.id}] "${h.match}" @${h.index} (${h.note})`);
  const more = hits.length > 12 ? `\n  …and ${hits.length - 12} more` : "";
  const where = context ? ` on ${context}` : "";
  return `Demo/fixture data leaked${where} (empty production org must not render Acme/Northwind/4242/acme.example):\n${lines.join("\n")}${more}`;
}

export function assertNoBannedFixtureLeaks(text: string, context?: string): void {
  const hits = findBannedFixtureLeaks(text);
  if (hits.length === 0) return;
  throw new Error(formatBannedFixtureLeaks(hits, context));
}
