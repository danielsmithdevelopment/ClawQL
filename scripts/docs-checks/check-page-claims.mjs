#!/usr/bin/env node
/**
 * Looks for claims on the built public pages that docs/launch/claims-list.md does not list.
 *
 * It only looks for wording that a script can recognise reliably:
 *   - on every public page and the README: a named certification or regulation, and
 *     "tamper-proof"
 *   - on the website and the README only: "guarantee", "certified" and similar words, and
 *     every percentage, multiple or time in milliseconds. In the docs these mostly describe
 *     settings and other products, so finding them there would mean little.
 *
 * It does not understand sentences. A new claim in other words ("the fastest gateway"), or a
 * second claim that reuses a term the page already lists, is not found. A person still has to
 * read page changes. It also cannot tell whether a listed proof really supports its claim.
 *
 * It cannot find a statement that was once true and is now outdated, such as a limit that the
 * product no longer has. launch-pages.test.mjs compares a few such statements on the
 * data-handling and privacy pages with the code. All others need a person.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { stripNonContent, textOf } from "./html.mjs";
import { compareWithKnown, loadKnownIssues } from "./known-issues.mjs";
import { loadSites, rootFrom, routeOf, walk } from "./sites.mjs";

const TERMS_EVERYWHERE = [
  ["SOC 2", /\bSOC[ -]?2\b/i],
  ["HIPAA", /\bHIPAA\b/i],
  ["FedRAMP", /\bFedRAMP\b/i],
  ["ISO 27001", /\bISO(?:\/IEC)?[ -]?27001\b/i],
  ["GDPR", /\bGDPR\b/i],
  ["PCI DSS", /\bPCI(?:[ -]DSS)?\b/],
  ["HITRUST", /\bHITRUST\b/i],
  ["CJIS", /\bCJIS\b/],
  ["FERPA", /\bFERPA\b/],
  ["CMMC", /\bCMMC\b/],
  ["FIPS", /\bFIPS\b/],
  ["tamper-proof", /\btamper[- ]?proof\b/i],
];

const TERMS_MARKETING = [
  ["guarantee", /\bguarantee[ds]?\b/i],
  ["unhackable", /\b(?:unhackable|unbreakable|bulletproof|hack-?proof)\b/i],
  ["certified", /\bcertified\b/i],
];

const FIGURE = /(?<![\w.,-])(\d[\d,]*(?:\.\d+)?)\s?(%|×|x(?![\w])|ms\b)/g;

const oneLine = (text) => text.replace(/\s+/g, " ").trim();

export function visibleText(html) {
  const clean = stripNonContent(html);
  const main =
    /<main\b[\s\S]*<\/main>/i.exec(clean)?.[0] ?? /<body\b[\s\S]*<\/body>/i.exec(clean)?.[0];
  return textOf(
    (main ?? clean)
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, "\n")
      .replace(
        /<\/(?:p|li|h\d|td|th|tr|div|dt|dd|summary|figcaption|button|section)>|<br\s*\/?>/gi,
        "\n"
      )
  );
}

export function claimTermsIn(text, { marketing }) {
  const found = new Set();
  for (const [term, re] of TERMS_EVERYWHERE) if (re.test(text)) found.add(term);
  if (marketing) {
    for (const [term, re] of TERMS_MARKETING) if (re.test(text)) found.add(term);
    for (const [, number, unit] of text.matchAll(FIGURE)) {
      found.add(`${number}${unit === "x" ? "×" : unit}`);
    }
  }
  return [...found];
}

/** The files an author edits for a page. A claims row may name any of them. */
export function sourcesOf(root, siteId, route) {
  const slug = route.replace(/^\/|\/$/g, "");
  if (siteId === "website") {
    const sources = [`apps/www/src/app/${slug ? `${slug}/` : ""}page.tsx`];
    for (const file of [`${slug}/index.html`, `${slug}.html`])
      sources.push(`apps/www/public/${file}`);
    return sources.filter((file) => existsSync(join(root, file)));
  }
  const content = join(root, "apps/docs-astro/src/content/docs");
  // The site drops dots from file names in its addresses.
  const file = walk(content)
    .map((path) => path.slice(content.length + 1).replace(/\\/g, "/"))
    .find((path) => path.replace(/\.mdx?$/, "").replaceAll(".", "") === (slug || "index"));
  if (!file) return [];
  const sync = readFileSync(join(root, "apps/docs-astro/scripts/sync-docs-sources.mjs"), "utf8");
  const target = file.replace(/\.mdx?$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const origin = new RegExp(`"(docs/[^"]+\\.md)",\\s*"${target}"`).exec(sync)?.[1];
  return [`apps/docs-astro/src/content/docs/${file}`, ...(origin ? [origin] : [])];
}

export function readClaimRows(text) {
  return text
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim())
    )
    .filter((cells) => cells.length >= 6 && cells[0] !== "ID" && !/^[-: ]+$/.test(cells[0]))
    .map(([id, surface, claim]) => ({ id, surface: surface.replaceAll("`", ""), claim }));
}

/** Website text also lives in shared files, so a row for one of those counts on any page. */
const isSharedWebsiteFile = (path) => /^apps\/www\/src\/(?:lib|components)\//.test(path);

export function unlistedClaims({ page, text, sources, marketing }, rows) {
  const relevant = rows.filter(
    ({ surface }) =>
      sources.includes(surface) || (page.startsWith("website:") && isSharedWebsiteFile(surface))
  );
  const listed = new Set(relevant.flatMap(({ claim }) => claimTermsIn(claim, { marketing: true })));
  return claimTermsIn(text, { marketing })
    .filter((term) => !listed.has(term))
    .map((term) => {
      const at = text
        .split(/\n|(?<=[.!?])\s/)
        .find((s) => claimTermsIn(s, { marketing }).includes(term));
      return {
        page,
        subject: term,
        problem: `${sources[0] ?? page} has no claims-list row that names this. The page says: "${oneLine(at ?? "").slice(0, 220)}"`,
      };
    });
}

export function readPages(root) {
  const pages = [
    {
      page: "README.md",
      text: readFileSync(join(root, "README.md"), "utf8").replace(/```[\s\S]*?```/g, "\n"),
      sources: ["README.md"],
      marketing: true,
    },
  ];
  for (const site of loadSites(root)) {
    for (const file of walk(site.dist).filter((path) => path.endsWith(".html"))) {
      const route = routeOf(site.dist, file);
      if (/^\/(?:404|_not-found)\/?$/.test(route)) continue;
      pages.push({
        page: `${site.id}:${route}`,
        text: visibleText(readFileSync(file, "utf8")),
        sources: sourcesOf(root, site.id, route),
        marketing: site.id === "website",
      });
    }
  }
  return pages;
}

function main() {
  const root = rootFrom(process.argv);
  const rows = readClaimRows(readFileSync(join(root, "docs/launch/claims-list.md"), "utf8"));
  const pages = readPages(root);
  const problems = pages.flatMap((page) => unlistedClaims(page, rows));
  if (process.argv.includes("--json")) console.log(JSON.stringify(problems, null, 2));
  const { errors, stillKnown } = compareWithKnown(problems, loadKnownIssues(root).unlistedClaims);
  if (errors.length) {
    console.error(`page claims: ${errors.length} problem(s)\n`);
    for (const error of errors) console.error(`  ${error}\n`);
    process.exit(1);
  }
  console.log(`page claims: ${pages.length} pages read, no new problems, ${stillKnown} known.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
