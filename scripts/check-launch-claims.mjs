#!/usr/bin/env node
/**
 * T37 first slice: claims list + unpublished drafts.
 *
 * Run: npm run check:launch-claims
 * Self-test: node scripts/check-launch-claims.mjs --self-test
 */
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareWithKnown,
  KNOWN_ISSUES_PATH,
  loadKnownIssues,
} from "./docs-checks/known-issues.mjs";
import { LIMIT_CLAIMS } from "./launch-claims-limits.mjs";

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const REQUIRED_DRAFTS = [
  "docs/launch/README.md",
  "docs/launch/claims-list.md",
  "docs/launch/daniel-unknowns.md",
  "docs/launch/where-your-data-goes-draft.md",
  "docs/launch/support-and-help-draft.md",
  "docs/launch/announcement-draft.md",
  "docs/launch/release-notes-draft.md",
  "docs/launch/demo-script-draft.md",
  "docs/launch/faq-draft.md",
  "docs/launch/launch-videos-draft.md",
  "docs/launch/stage-pages-draft.md",
  "docs/legal/README.md",
  "docs/legal/DRAFT-terms-of-service.md",
  "docs/legal/DRAFT-dpa.md",
  "docs/legal/DRAFT-subprocessors.md",
  "docs/legal/DRAFT-service-level.md",
];

const LEGAL_DRAFTS = [
  "docs/legal/DRAFT-terms-of-service.md",
  "docs/legal/DRAFT-dpa.md",
  "docs/legal/DRAFT-subprocessors.md",
  "docs/legal/DRAFT-service-level.md",
];

const CLAIM_STATUSES = new Set(["proven", "accurate-limit", "unproven-hold", "not-published"]);

const UPTIME_SCAN_ROOTS = [
  "README.md",
  "apps/www/src",
  "apps/docs-astro/src/content/docs",
  "docs/getting-started",
  "docs/readme",
  "docs/launch",
  "docs/legal",
  "docs/announcements",
];

const UPTIME_SCAN_EXTS = new Set([".md", ".mdx", ".ts", ".tsx"]);

/** Availability percentages. Token-reduction figures such as 99.9% input reduction are out of scope. */
const UPTIME_PERCENT_RE =
  /\b(?:uptime|availability|monthly\s+uptime)\b[^.\n]{0,80}\b\d{2,3}(?:\.\d+)?\s*%|\b\d{2,3}(?:\.\d+)?\s*%\s*(?:uptime|availability)\b/i;

const APPROVED_LEGAL_RE =
  /\b(?:status:\s*approved|legally approved|approved by (?:counsel|lawyer))\b/i;

function walkFiles(root, rel, acc) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return;
  const st = statSync(abs);
  if (st.isFile()) {
    acc.push(rel.replace(/\\/g, "/"));
    return;
  }
  for (const name of readdirSync(abs)) {
    if (name === "node_modules" || name === ".git") continue;
    walkFiles(root, join(rel, name), acc);
  }
}

function listWwwPages(root) {
  const files = [];
  walkFiles(root, "apps/www/src/app", files);
  return files.filter((f) => f.endsWith("/page.tsx") || f === "apps/www/src/app/page.tsx");
}

function listGettingStarted(root) {
  const files = [];
  walkFiles(root, "docs/getting-started", files);
  walkFiles(root, "apps/docs-astro/src/content/docs/getting-started", files);
  return files.filter((f) => f.endsWith(".md") || f.endsWith(".mdx"));
}

function parseClaimRows(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 6) continue;
    if (cells[0] === "ID" || /^[-: ]+$/.test(cells[0])) continue;
    rows.push({
      id: cells[0],
      surface: cells[1].replace(/`/g, ""),
      claim: cells[2],
      status: cells[3],
      proof: cells[4].replace(/`/g, ""),
      later: cells[5],
    });
  }
  return rows;
}

function parseCoveragePaths(text) {
  const paths = new Set();
  for (const line of text.split("\n")) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|/);
    if (m) paths.add(m[1]);
  }
  return paths;
}

const LIMITS_TEST = "scripts/launch-claims-limits.test.mjs";

const PROOF_FILE_RE = /\.(?:[cm]?[jt]sx?|sh|py|rs|go|tla|json|csv)$/;

/** Files that state or index claims. They cannot also prove them. */
const STATES_CLAIMS = [
  { re: /^README\.md$|\.mdx?$/, why: "is a page or document" },
  { re: /^docs\/(?!benchmarks\/|examples\/)/, why: "is documentation" },
  { re: /^apps\/docs-astro\/(?:src\/content|public)\//, why: "is a published docs page" },
  {
    re: /^apps\/www\/(?:public|src\/(?:app|lib|components\/sections))\/(?!.*\.test\.)/,
    why: "is website page content",
  },
  { re: /^scripts\/(?:check-[^/]+|launch-claims-limits)\.mjs$/, why: "is a checker script" },
];

/** Returns the reasons that a claim's Proof cell is not acceptable. */
function proofProblems(row, root) {
  const paths = row.proof
    .split(/[\s,;]+/)
    .filter((token) => token.includes("/") || /\.\w+$/.test(token));
  if (row.status === "unproven-hold") {
    return row.proof === "not proven"
      ? []
      : ['an unproven-hold claim must have the proof "not proven"'];
  }
  if (paths.length === 0)
    return [`a ${row.status} claim must name a test, code or measurement file`];
  return paths.flatMap((path) => {
    if (path === row.surface) return [`it uses its own page as proof: ${path}`];
    if (!existsSync(join(root, path)) || !statSync(join(root, path)).isFile()) {
      return [`the proof file does not exist: ${path}`];
    }
    if (path === LIMITS_TEST) {
      // This test reads the page text. It can keep a stated limit in place, not prove a feature.
      if (row.status === "proven")
        return [`${path} only reads the page, so it cannot prove a claim`];
      return LIMIT_CLAIMS.some(({ id }) => id === row.id)
        ? []
        : [`${path} does not check ${row.id}`];
    }
    const states = STATES_CLAIMS.find(({ re }) => re.test(path));
    if (states) return [`the proof ${states.why}, not a test, code or measurement: ${path}`];
    return PROOF_FILE_RE.test(path)
      ? []
      : [`the proof is not a test, code or measurement: ${path}`];
  });
}

function scanUptime(root) {
  const files = [];
  for (const rel of UPTIME_SCAN_ROOTS) walkFiles(root, rel, files);
  const hits = [];
  for (const rel of files) {
    const ext = extname(rel);
    if (!UPTIME_SCAN_EXTS.has(ext) && rel !== "README.md") continue;
    const text = readFileSync(join(root, rel), "utf8");
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (!UPTIME_PERCENT_RE.test(line)) return;
      const historical =
        /previously listed|not backed|no invented|hard rule|illustrative uptime/i.test(line);
      if (historical && rel.startsWith("docs/legal/")) return;
      hits.push({ file: rel, line: i + 1, excerpt: line.trim().slice(0, 160) });
    });
  }
  return hits;
}

function check(root) {
  const errors = [];

  for (const rel of REQUIRED_DRAFTS) {
    if (!existsSync(join(root, rel))) errors.push(`missing required file: ${rel}`);
  }

  const claimsPath = join(root, "docs/launch/claims-list.md");
  if (!existsSync(claimsPath)) {
    return errors;
  }
  const claimsText = readFileSync(claimsPath, "utf8");
  if (
    !/unpublished/i.test(claimsText) &&
    !/do not publish/i.test(readFileSync(join(root, "docs/launch/README.md"), "utf8"))
  ) {
    errors.push("docs/launch/README.md must say the drafts are unpublished");
  }

  const coverage = parseCoveragePaths(claimsText);
  const requiredSurfaces = ["README.md", ...listWwwPages(root), ...listGettingStarted(root)];
  for (const surface of requiredSurfaces) {
    if (![...coverage].some((p) => p === surface || claimsText.includes(surface))) {
      errors.push(`claims list does not cover surface: ${surface}`);
    }
  }

  const rows = parseClaimRows(claimsText);
  if (rows.length < 20) {
    errors.push(`claims list has too few claim rows (${rows.length})`);
  }
  const ids = new Set();
  for (const row of rows) {
    if (ids.has(row.id)) errors.push(`duplicate claim id: ${row.id}`);
    ids.add(row.id);
    if (!CLAIM_STATUSES.has(row.status)) {
      errors.push(
        `${row.id}: status must be proven, accurate-limit, unproven-hold, or not-published`
      );
    }
    for (const problem of proofProblems(row, root)) errors.push(`${row.id}: ${problem}`);
    if (row.status === "unproven-hold" && !/hold|remove|later|T37|Daniel/i.test(row.later)) {
      errors.push(`${row.id}: unproven-hold rows must say what happens later`);
    }
  }

  if (existsSync(join(root, KNOWN_ISSUES_PATH))) {
    const unproven = rows
      .filter((row) => row.status === "unproven-hold")
      .map((row) => ({
        page: row.surface,
        subject: row.id,
        problem: `No test, code or measurement proves: ${row.claim}`,
      }));
    errors.push(...compareWithKnown(unproven, loadKnownIssues(root).unprovenClaims).errors);
  } else {
    errors.push(`missing required file: ${KNOWN_ISSUES_PATH}`);
  }

  const pricing = readFileSync(join(root, "apps/www/src/app/pricing/page.tsx"), "utf8");
  if (!pricing.includes("None published") || !pricing.includes("Order Form only")) {
    errors.push("pricing page must keep SLA wording None published / Order Form only");
  }

  const sitemap = readFileSync(join(root, "apps/www/src/app/sitemap.ts"), "utf8");
  if (sitemap.includes("'/legal") || sitemap.includes('"/legal')) {
    errors.push("sitemap must not publish /legal routes");
  }
  if (existsSync(join(root, "apps/www/src/app/legal"))) {
    errors.push("apps/www/src/app/legal must stay unpublished in this slice");
  }

  for (const rel of LEGAL_DRAFTS) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    if (!/\bDRAFT\b/.test(text)) errors.push(`${rel} must stay marked DRAFT`);
    if (!/pending lawyer review|pending counsel/i.test(text)) {
      errors.push(`${rel} must stay pending lawyer review`);
    }
    if (APPROVED_LEGAL_RE.test(text)) {
      errors.push(`${rel} must not be marked approved`);
    }
    if (!/Ontologiql/.test(text)) errors.push(`${rel} must use the launch name Ontologiql`);
    if (!/Pragmatic Vectors LLC/.test(text)) {
      errors.push(`${rel} must name Pragmatic Vectors LLC`);
    }
    if (!/not approved/i.test(text)) errors.push(`${rel} must say it is not approved`);
  }

  const legalReadme = existsSync(join(root, "docs/legal/README.md"))
    ? readFileSync(join(root, "docs/legal/README.md"), "utf8")
    : "";
  if (legalReadme && !/not approved/i.test(legalReadme)) {
    errors.push("docs/legal/README.md must say the drafts are not approved");
  }

  for (const rel of [
    "docs/launch/announcement-draft.md",
    "docs/launch/release-notes-draft.md",
    "docs/launch/demo-script-draft.md",
    "docs/launch/faq-draft.md",
    "docs/launch/where-your-data-goes-draft.md",
    "docs/launch/support-and-help-draft.md",
    "docs/launch/stage-pages-draft.md",
    "docs/launch/launch-videos-draft.md",
  ]) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    if (!/do not publish/i.test(text)) errors.push(`${rel} must say Do not publish`);
  }

  const stage = existsSync(join(root, "docs/launch/stage-pages-draft.md"))
    ? readFileSync(join(root, "docs/launch/stage-pages-draft.md"), "utf8")
    : "";
  if (stage) {
    if (!/Stage 2/.test(stage) || !/not available/i.test(stage)) {
      errors.push("stage-pages draft must mark Stage 2 as not available");
    }
    if (!/Stage 3/.test(stage) || !/Ontologiql Local/.test(stage)) {
      errors.push("stage-pages draft must mention Stage 3 / Ontologiql Local as not available");
    }
  }

  const unknowns = existsSync(join(root, "docs/launch/daniel-unknowns.md"))
    ? readFileSync(join(root, "docs/launch/daniel-unknowns.md"), "utf8")
    : "";
  if (unknowns) {
    for (const needle of ["data region", "retention", "response time", "email"]) {
      if (!unknowns.toLowerCase().includes(needle)) {
        errors.push(`daniel-unknowns.md must list ${needle}`);
      }
    }
  }

  for (const hit of scanUptime(root)) {
    errors.push(`uptime percentage on ${hit.file}:${hit.line}: ${hit.excerpt}`);
  }

  return errors;
}

function writeFixture(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function minimalRepo() {
  const pages = ["apps/www/src/app/page.tsx", "apps/www/src/app/pricing/page.tsx"];
  const coverage = ["README.md", ...pages, "docs/getting-started/cloud.md"]
    .map((p) => `| \`${p}\` | covered |`)
    .join("\n");
  const claimRows = Array.from({ length: 20 }, (_, i) => {
    const n = i + 1;
    return `| C${n} | \`README.md\` | claim ${n} | proven | \`src/feature.test.ts\` | keep |`;
  }).join("\n");
  return {
    "README.md": "ClawQL README\n",
    "src/feature.test.ts": "test\n",
    [KNOWN_ISSUES_PATH]: JSON.stringify({ unprovenClaims: [] }),
    "apps/www/src/app/page.tsx": "export default function Page() { return null }\n",
    "apps/www/src/app/pricing/page.tsx":
      "Developer: 'None published'\nProfessional: 'Order Form only'\n",
    "apps/www/src/app/sitemap.ts": "const ROUTES = [{ path: '/' }]\n",
    "docs/getting-started/cloud.md": "getting started\n",
    "docs/launch/README.md": "Do not publish.\n",
    "docs/launch/claims-list.md": `# Claims\n\n| Surface | Notes |\n| --- | --- |\n${coverage}\n\n| ID | Surface | Claim | Status | Proof | Later |\n| --- | --- | --- | --- | --- | --- |\n${claimRows}\n`,
    "docs/launch/daniel-unknowns.md": "data region\nretention\nresponse time\nemail provider\n",
    "docs/launch/where-your-data-goes-draft.md": "Do not publish.\n",
    "docs/launch/support-and-help-draft.md": "Do not publish.\n",
    "docs/launch/announcement-draft.md": "Do not publish.\n",
    "docs/launch/release-notes-draft.md": "Do not publish.\n",
    "docs/launch/demo-script-draft.md": "Do not publish.\n",
    "docs/launch/faq-draft.md": "Do not publish.\n",
    "docs/launch/launch-videos-draft.md": "Do not publish.\n",
    "docs/launch/stage-pages-draft.md":
      "Do not publish.\nStage 2 is not available.\nStage 3 Ontologiql Local is not available.\n",
    "docs/legal/README.md": "DRAFT. Not approved.\n",
    "docs/legal/DRAFT-terms-of-service.md":
      "DRAFT pending lawyer review. Not approved. Ontologiql. Pragmatic Vectors LLC.\n",
    "docs/legal/DRAFT-dpa.md":
      "DRAFT pending lawyer review. Not approved. Ontologiql. Pragmatic Vectors LLC.\n",
    "docs/legal/DRAFT-subprocessors.md":
      "DRAFT pending lawyer review. Not approved. Ontologiql. Pragmatic Vectors LLC.\n",
    "docs/legal/DRAFT-service-level.md":
      "DRAFT pending lawyer review. Not approved. Ontologiql. Pragmatic Vectors LLC.\nNo numerical Monthly Uptime Percentage.\n",
  };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "launch-claims-"));
  try {
    writeFixture(dir, minimalRepo());
    const ok = check(dir);
    if (ok.length) throw new Error(`self-test expected clean fixture, got:\n${ok.join("\n")}`);

    writeFileSync(join(dir, "apps/www/src/app/page.tsx"), "We commit to 99.9% uptime.\n");
    const uptimeHits = check(dir);
    if (!uptimeHits.some((e) => e.includes("uptime percentage"))) {
      throw new Error("self-test expected uptime percentage to fail");
    }

    writeFixture(dir, minimalRepo());
    writeFileSync(
      join(dir, "docs/legal/DRAFT-terms-of-service.md"),
      "DRAFT pending lawyer review. Not approved.\nStatus: approved\nOntologiql. Pragmatic Vectors LLC.\n"
    );
    const approvedHits = check(dir);
    if (!approvedHits.some((e) => /approved|not approved/i.test(e))) {
      throw new Error("self-test expected approved legal draft to fail");
    }

    writeFixture(dir, minimalRepo());
    writeFileSync(join(dir, "docs/launch/claims-list.md"), "# empty\n");
    const missingHits = check(dir);
    if (!missingHits.some((e) => e.includes("does not cover") || e.includes("too few"))) {
      throw new Error("self-test expected incomplete claims list to fail");
    }

    const withRow = (row) => {
      const files = minimalRepo();
      files["docs/launch/claims-list.md"] += `${row}\n`;
      writeFixture(dir, files);
      return check(dir);
    };
    const badRows = [
      ["| X1 | `README.md` | c | proven | `README.md` | keep |", "own page as proof"],
      ["| X2 | `README.md` | c | proven | `src/gone.test.ts` | keep |", "does not exist"],
      ["| X3 | `README.md` | c | proven | see the code | keep |", "must name a test"],
      ["| X4 | `README.md` | c | proven | `docs/getting-started/cloud.md` | keep |", "is a page"],
      ["| X5 | `README.md` | c | proven | `apps/www/src/app/page.tsx` | keep |", "page content"],
      ["| X6 | `README.md` | c | unproven-hold | not proven | Hold |", "NEW  README.md"],
    ];
    for (const [row, expected] of badRows) {
      if (!withRow(row).some((error) => error.includes(expected))) {
        throw new Error(`self-test expected "${expected}" for: ${row}`);
      }
    }
    writeFixture(dir, minimalRepo());
    const stale = [{ pages: ["README.md"], items: ["C1"], problem: "p", fix: "f" }];
    writeFixture(dir, { [KNOWN_ISSUES_PATH]: JSON.stringify({ unprovenClaims: stale }) });
    if (!check(dir).some((error) => error.includes("FIXED but still listed"))) {
      throw new Error("self-test expected a proven claim that is still a known issue to fail");
    }

    console.log("check-launch-claims self-test OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

const errors = check(defaultRoot);
if (errors.length) {
  console.error(`check:launch-claims failed — ${errors.length} issue(s):\n`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
console.log("check:launch-claims OK");
