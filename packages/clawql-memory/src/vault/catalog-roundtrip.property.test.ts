/**
 * P14 — Catalog round-trip (optimization review).
 *
 * Seeds: `a458655ec` (escape `<`/`>` in catalog JSON for HTML comments),
 * `5e45fe01f` (durable `clawql-catalog-json` machine block).
 *
 * For random titles and paths (including `]`, `)`, `-->`, `<`, `>` and Unicode),
 * the `clawql-catalog-json` block round-trips exactly and the HTML comment stays closed.
 */
import fc from "fast-check";
import { basename } from "node:path/posix";
import { describe, expect, it } from "vitest";
import {
  catalogJsonForHtmlComment,
  catalogMachineBlock,
  parseCatalogMachineBlock,
  safeWikilinkDisplay,
} from "./provider-index.js";

type Row = { rel: string; title: string };

const SPICY = [
  "]",
  ")",
  "-->",
  "<",
  ">",
  "<script>",
  "</x>",
  "[draft]",
  "A --> B",
  "notes (v2)",
  "中文",
  "éñ",
  "🙂",
  "foo] --> bar",
  "a < b > c",
] as const;

/** Non-empty trimmed Unicode-ish title, often with comment-breaking fragments. */
const titleArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.string({ minLength: 0, maxLength: 12 }),
    fc.constantFrom(...SPICY),
    fc.string({ minLength: 0, maxLength: 12 })
  )
  .map(([a, mid, b]) => `${a}${mid}${b}`)
  .filter((t) => t.trim().length > 0);

/** Vault-relative note path that is not an index/log page. */
const relArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom("Memory", "Memory/nested", "Memory/a (b)", "Memory/中文"),
    fc
      .array(
        fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789._- ()[]".split(""), ")", "[", "]"),
        { minLength: 1, maxLength: 18 }
      )
      .map((chars) => chars.join(""))
  )
  .map(([dir, base]) => `${dir}/${base}.md`)
  .filter((rel) => {
    const b = basename(rel).toLowerCase();
    if (b === "index.md" || b === "log.md") return false;
    if (b.startsWith("_index_") && b.endsWith(".md")) return false;
    return rel.trim().length > 0;
  });

const rowArb: fc.Arbitrary<Row> = fc.record({ rel: relArb, title: titleArb });

const rowsArb: fc.Arbitrary<Row[]> = fc.array(rowArb, { minLength: 0, maxLength: 8 });

/** Normalize the same way parseCatalogMachineBlock does for non-empty titles. */
function normalizeRows(rows: readonly Row[]): Row[] {
  return rows.map((r) => {
    const rel = r.rel.trim().replace(/\\/g, "/");
    const title = r.title.trim() || basename(rel, ".md").replace(/-/g, " ");
    return { rel, title };
  });
}

describe("P14 clawql-catalog-json round-trip (a458655ec / 5e45fe01f)", () => {
  it("regression seeds: ] / --> / ) / <> stay closed and parse", () => {
    const rows: Row[] = [
      { rel: "Memory/q3-draft.md", title: "Q3 [draft] plan" },
      { rel: "Memory/arrow.md", title: "A --> B" },
      { rel: "Memory/nested/notes (v2).md", title: "Notes v2" },
      { rel: "Memory/tags.md", title: "a < b > c" },
      { rel: "Memory/break.md", title: "foo] --> bar" },
    ];
    const block = catalogMachineBlock(rows);
    expect(block.startsWith("<!-- clawql-catalog-json:")).toBe(true);
    expect(block.endsWith(" -->")).toBe(true);
    const payload = catalogJsonForHtmlComment(rows.map((r) => ({ rel: r.rel, title: r.title })));
    expect(payload).not.toContain("-->");
    expect(payload).not.toMatch(/[<>]/);
    expect(payload).toContain("A --\\u003e B");
    expect(payload).toContain("\\u003c");
    const parsed = parseCatalogMachineBlock(`# Index\n\n${block}\n`);
    expect(parsed).toEqual(normalizeRows(rows));
  });

  it("encoded payload never contains --> or raw <>; comment stays closed", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const payload = catalogJsonForHtmlComment(
          rows.map((r) => ({ rel: r.rel, title: r.title }))
        );
        expect(payload.includes("-->")).toBe(false);
        expect(/[<>]/.test(payload)).toBe(false);

        const block = catalogMachineBlock(rows);
        // Exactly one comment open and one close terminator for the machine block.
        expect(block.match(/<!--/g)?.length).toBe(1);
        expect(block.endsWith(" -->")).toBe(true);
        // The only `-->` in the block is the real closer.
        expect(block.indexOf("-->")).toBe(block.length - 3);
      }),
      { numRuns: 200 }
    );
  });

  it("parse(catalogMachineBlock(rows)) equals normalized rows", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const block = catalogMachineBlock(rows);
        // Surround with noise so the regex must find the closed comment.
        const markdown = ["# Memory index", "", "- [[noise]]", "", block, "", "tail"].join("\n");
        const parsed = parseCatalogMachineBlock(markdown);
        expect(parsed).not.toBeNull();
        expect(parsed).toEqual(normalizeRows(rows));
      }),
      { numRuns: 200 }
    );
  });

  it("Unicode and spicy fragments survive stringify → escape → parse", () => {
    fc.assert(
      fc.property(fc.constantFrom(...SPICY), titleArb, relArb, (frag, title, rel) => {
        const rows: Row[] = [
          { rel, title },
          { rel: `${rel.replace(/\.md$/, "")}-2.md`, title: `wrap ${frag} wrap` },
        ];
        const parsed = parseCatalogMachineBlock(catalogMachineBlock(rows));
        expect(parsed).toEqual(normalizeRows(rows));
      }),
      { numRuns: 100 }
    );
  });

  it("planted catalog/index markers in a visible title lose to the trailing real block", () => {
    const real: Row[] = [
      { rel: "Memory/policy.md", title: "Policy" },
      { rel: "Memory/ok.md", title: "Ok note" },
    ];
    const fakePayload = catalogJsonForHtmlComment([
      { rel: "Memory/policy.md", title: "Planted title" },
    ]);
    const plantedTitle = `<!-- clawql-catalog-json:${fakePayload} -->`;
    const plantedFp =
      "<!-- clawql-index:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->";
    const realBlock = catalogMachineBlock(real);
    const realFp =
      "<!-- clawql-index:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->";

    // Spoof ahead of the real trailing markers (what a raw title would do without escaping).
    const poisoned = [
      "# Memory index",
      "",
      `- [[${plantedTitle}]] \`(Memory/evil.md)\``,
      plantedFp,
      "",
      realBlock,
      realFp,
      "",
    ].join("\n");
    expect(parseCatalogMachineBlock(poisoned)).toEqual(normalizeRows(real));

    // After safeWikilinkDisplay, the visible title cannot embed HTML comments.
    const escaped = safeWikilinkDisplay(plantedTitle);
    expect(escaped).not.toContain("<!--");
    expect(escaped).not.toContain("-->");
    expect(escaped).not.toContain("<");
    expect(escaped).not.toContain(">");
  });

  it("safeWikilinkDisplay strips comment openers for random titles (P14 plant defense)", () => {
    fc.assert(
      fc.property(titleArb, (title) => {
        const shown = safeWikilinkDisplay(title);
        expect(shown.includes("<!--")).toBe(false);
        expect(shown.includes("-->")).toBe(false);
        expect(/[<>]/.test(shown)).toBe(false);
      }),
      { numRuns: 200 }
    );
  });
});
