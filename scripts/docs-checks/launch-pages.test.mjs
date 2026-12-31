/**
 * Launch rows from the T40 test plan that the built pages can answer: WEB-01, 03, 05, 06, 08, 10.
 * A problem that waits for a page fix must be in known-issues.json under "launchPages".
 *
 * Needs both built sites and the built program.
 * Run: node --test scripts/docs-checks/launch-pages.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { readClaimRows, readPages } from "./check-page-claims.mjs";
import { decodeEntities, stripNonContent, tags, textOf } from "./html.mjs";
import { compareWithKnown, loadKnownIssues } from "./known-issues.mjs";
import { loadSites, neutralName, resolvePath, rootFrom } from "./sites.mjs";

const root = rootFrom([]);
const pages = readPages(root);
const website = loadSites(root).find(({ id }) => id === "website");
const websitePages = pages.filter(({ page }) => page.startsWith("website:"));
const recorded = loadKnownIssues(root).launchPages;
const source = (path) => readFileSync(join(root, path), "utf8");
const textOfPage = (page) => pages.find((p) => p.page === page).text.replace(/\s+/g, " ");
const htmlOf = ({ page }) =>
  readFileSync(resolvePath(website, page.slice("website:".length)).file, "utf8");
const sentencesOf = (text) =>
  text.split(/\n|(?<=[.!?])\s/).map((s) => s.replace(/\s+/g, " ").trim());

const used = new Set();
/** The row passes only when its findings are exactly the recorded ones. */
function assertRow(row, findings) {
  used.add(row);
  const mine = recorded.filter((entry) => entry.row === row);
  assert.deepEqual(compareWithKnown(findings, mine).errors, []);
}

/** WEB-01 */
export function signInLinks(html) {
  return [...stripNonContent(html).matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)]
    .filter((m) => /^\s*sign in\b/i.test(textOf(m[2])))
    .map((m) => neutralName(decodeEntities(m[1])));
}
const CONSOLE_SIGN_IN = /^https:\/\/cloud\.clawql\.com\/login(?:\?|$)/;

/** WEB-05 */
const UNFINISHED =
  /\bTB[ACD]\b|\bTODO\b|\bto be (?:decided|confirmed|determined)\b|\bpending \w+ confirmation\b/i;
const EXPORT_LIMIT = /capped at [\d,]+ files[^.;]*/i;

/** WEB-06: a statement about hardware proof must say that it is optional or not here yet. */
const HARDWARE_PROOF = /\bhardware[- ](?:verified|verification|attested|proven)\b/i;
const NOT_YET = /\b(?:optional|planned|software-simulated|when hardware adapters ship|not)\b/i;

/** WEB-10: names from docs/launch/stage-pages-draft.md that can only mean the later feature. */
const LATER_STAGE =
  /\b(?:headscale|tailscale|custom mcp servers?|tool groups?|(?:ontologiql|clawql) local|shar(?:e|ing) (?:a|your|the) computer)\b/i;
const SAYS_LATER = /\b(?:planned|not available|roadmap|coming|later)\b/i;

export const badSentences = (text, claim, allowed) =>
  sentencesOf(text).filter((s) => claim.test(s) && !allowed.test(s));

describe("WEB-01 sign in", () => {
  // The console has no address yet while hosted sign-up is closed, so no page may link to it.
  const signUpOpen = /export const hostedSelfServeCheckoutOpen = true/.test(
    source("apps/www/src/lib/pricing.ts")
  );

  it("WEB-01 Sign in goes to the console, and is not shown while hosted sign-up is closed", () => {
    let checked = 0;
    for (const page of websitePages) {
      const html = htmlOf(page);
      if (!/<header\b/i.test(html)) continue;
      const links = signInLinks(html);
      if (signUpOpen) assert.ok(links.length > 0, `${page.page} has no Sign in link`);
      else assert.deepEqual(links, [], page.page);
      for (const link of links) assert.match(link, CONSOLE_SIGN_IN, page.page);
      checked += 1;
    }
    assert.ok(checked > 30, `only ${checked} pages were checked`);
  });

  it("WEB-01 a Sign in link to another place is found", () => {
    const [link] = signInLinks('<a class="x" href="/signup"><span>Sign in</span></a>');
    assert.equal(link, "/signup");
    assert.doesNotMatch(link, CONSOLE_SIGN_IN);
  });
});

describe("WEB-03 pricing page", () => {
  const home = mkdtempSync(join(tmpdir(), "launch-pages-"));
  after(() => rmSync(home, { recursive: true, force: true }));

  function toolsOfFreshInstall() {
    return new Promise((resolve, reject) => {
      const child = spawn("node", [join(root, "bin/clawql-mcp.mjs")], {
        env: { PATH: process.env.PATH, HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      let errors = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`the server did not list its tools: ${errors.slice(-800)}`));
      }, 60_000);
      child.stderr.on("data", (chunk) => (errors += chunk));
      child.on("error", reject);
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const line = output.split("\n").find((l) => l.includes('"id":2') && l.endsWith("}"));
        if (!line) return;
        clearTimeout(timer);
        child.kill("SIGKILL");
        resolve(JSON.parse(line).result.tools.map(({ name }) => name));
      });
      const send = (message) =>
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "launch-pages", version: "1" },
        },
      });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/list" });
    });
  }

  it("WEB-03 a new self-hosted install has every tool that the pricing page lists", async () => {
    const text = textOfPage("website:/pricing/");
    assert.match(text, /search, execute, audit, cache, and skills/);
    assert.match(text, /memory_ingest and memory_recall/);
    const tools = await toolsOfFreshInstall();
    for (const tool of ["search", "execute", "audit", "cache", "memory_ingest", "memory_recall"]) {
      assert.ok(tools.includes(tool), `${tool} is not in ${tools.join(", ")}`);
    }
    assert.ok(tools.some((name) => name.startsWith("skills_")));
  });

  it("WEB-03 the pricing page states no hosted price while hosted checkout is closed", () => {
    assert.match(
      source("apps/www/src/lib/pricing.ts"),
      /export const hostedSelfServeCheckoutOpen = false/,
      "Hosted checkout has opened. Compare the published prices and limits with billing instead."
    );
    const text = textOfPage("website:/pricing/");
    assert.match(text, /Hosted pricing is not announced yet/);
    assert.doesNotMatch(text, /[$€£]\s?\d/);
  });
});

describe("WEB-05 data-handling page", () => {
  const DATA_PAGES = ["website:/data-handling/", "website:/privacy-policy/"];
  const exportCode = source("apps/dashboard/src/lib/managed/live/org-export.ts");
  const deleteCode = source("apps/dashboard/src/lib/managed/live/org-delete.ts");

  it("WEB-05 the page has no unfinished notes, and no export limit that the product lacks", () => {
    // The limit counts as real only when the export code sets one.
    const hasLimit = /_MAX_(?:EXPORT_)?(?:FILES|FILE_COUNT)\b\s*=/.test(exportCode);
    assertRow(
      "WEB-05",
      DATA_PAGES.flatMap((page) => {
        const text = textOfPage(page);
        const found = [UNFINISHED.exec(text)?.[0], hasLimit ? null : EXPORT_LIMIT.exec(text)?.[0]];
        return found
          .filter(Boolean)
          .map((subject) => ({ page, subject, problem: "unfinished or outdated" }));
      })
    );
  });

  it("WEB-05 the sign-in window on the page is the one that export and deletion use", () => {
    const page = textOfPage(DATA_PAGES[0]);
    const minutes = Number(
      /same (\d+)-minute window/.exec(page)?.[1] ?? /within the last (\d+) minutes/.exec(page)?.[1]
    );
    const seconds = (code, name) => Number(new RegExp(`${name} = (\\d+);`).exec(code)?.[1]);
    assert.equal(seconds(exportCode, "ORG_EXPORT_FRESH_SIGN_IN_SECONDS"), minutes * 60);
    assert.equal(seconds(deleteCode, "ORG_DELETE_FRESH_SIGN_IN_SECONDS"), minutes * 60);
  });

  it("WEB-05 unfinished notes and limits are found", () => {
    for (const text of ["Region: TBD", "A target remains pending legal confirmation"]) {
      assert.match(text, UNFINISHED);
    }
    assert.match("Exports are capped at 10 files", EXPORT_LIMIT);
    assert.doesNotMatch("Exports hold every file.", EXPORT_LIMIT);
  });
});

describe("WEB-06 security wording", () => {
  const surfaces = [...websitePages, pages.find(({ page }) => page === "README.md")];

  it("WEB-06 no page says that hardware proof works today", () => {
    assertRow(
      "WEB-06",
      surfaces.flatMap(({ page, text }) =>
        badSentences(text, HARDWARE_PROOF, NOT_YET).map((subject) => ({
          page,
          subject,
          problem: "says hardware proof without saying that it is optional or planned",
        }))
      )
    );
  });

  it("WEB-06 the home page and README say optional hardware attestation", () => {
    for (const page of ["website:/", "README.md"]) {
      assert.match(textOfPage(page), /optional hardware attestation/i, page);
    }
  });

  it("WEB-06 every page that names clawql-tee says that it is optional, simulated or planned", () => {
    for (const { page, text } of surfaces.filter((p) => /\bclawql-tee\b/.test(p.text))) {
      assert.match(text, /\b(?:optional|software-simulated|planned)\b/i, page);
    }
  });

  it("WEB-06 a claim of hardware proof is found", () => {
    const find = (text) => badSentences(text, HARDWARE_PROOF, NOT_YET).length;
    assert.equal(find("Every action is hardware-verified."), 1);
    assert.equal(find("Hardware verification is planned."), 0);
  });
});

describe("WEB-08 benchmarks page", () => {
  const label = /placeholderLabel: '([^']+)'/.exec(
    source("apps/www/src/lib/gateway-benchmarks.ts")
  )?.[1];
  // The label is also an attribute, so look at the markup and not only at the visible text.
  const showsPlaceholder = (html) => stripNonContent(html).includes(label);

  it("WEB-08 the page has a real video or no video section", () => {
    assert.ok(label, "the placeholder text has moved, so this test looks for nothing");
    const html = htmlOf({ page: "website:/benchmarks/" });
    assert.ok(!showsPlaceholder(html), "the page shows the video placeholder");
    for (const { name, attrs } of tags(html)) {
      if (name !== "video" || !attrs.src?.startsWith("/")) continue;
      assert.ok(resolvePath(website, attrs.src)?.file, `${attrs.src} is missing`);
    }
  });

  it("WEB-08 an empty video section is found", () => {
    assert.ok(showsPlaceholder(`<div role="img" aria-label="${label}"></div>`));
  });
});

describe("WEB-10 claims, videos and later stages", () => {
  const rows = readClaimRows(source("docs/launch/claims-list.md"));

  it("WEB-10 every page with a video has a row in the claims list", () => {
    const withVideo = websitePages.filter((page) =>
      [...tags(htmlOf(page))].some(({ name }) => name === "video")
    );
    assert.ok(withVideo.length > 0);
    for (const { page, sources } of withVideo) {
      assert.ok(
        rows.some(({ surface }) => sources.includes(surface)),
        page
      );
    }
  });

  it("WEB-10 no website page offers a Stage 2 or Stage 3 feature", () => {
    assertRow(
      "WEB-10",
      websitePages.flatMap(({ page, text }) =>
        badSentences(text, LATER_STAGE, SAYS_LATER).map((subject) => ({
          page,
          subject,
          problem: "names a later stage without saying so",
        }))
      )
    );
  });

  it("WEB-10 an offer of a later stage is found", () => {
    const find = (text) => badSentences(text, LATER_STAGE, SAYS_LATER).length;
    assert.equal(find("Connect over Tailscale today."), 1);
    assert.equal(find("Tool groups are planned."), 0);
  });
});

it("every launchPages entry in known-issues.json belongs to a row that is checked here", () => {
  for (const { row } of recorded) assert.ok(used.has(row), `no check uses row ${row}`);
});
