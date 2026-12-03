#!/usr/bin/env node
/**
 * CI guard: ban mechanically-detectable product-claim phrases in agent-facing
 * and public marketing surfaces. Judgment leftovers stay in AGENTS.md (short).
 *
 * Run: npm run check:agent-claims
 * Self-test: node scripts/check-agent-claims.mjs --self-test
 */
import {
  readFileSync,
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join, extname } from "node:path";
import { tmpdir } from "node:os";

const root = join(import.meta.dirname, "..");

/** Phrases that must not appear as affirmative product claims. */
const BANNED = [
  {
    id: "exactly-once-claim",
    re: /\bexactly[-\s]once\b/i,
    tip: 'Prefer "at most once". Interrupted writes are outcome unknown.',
  },
  {
    id: "rpo-zero",
    re: /\bRPO\s*=\s*0\b/i,
    tip: "celld fleet mode uses disk quorum before bucket upload finishes — do not claim RPO=0.",
  },
  {
    id: "fedramp-ready",
    re: /\bFedRAMP[-\s]?ready\b/i,
    tip: "No FedRAMP authorization — do not say FedRAMP-ready.",
  },
  {
    id: "hipaa-certified",
    re: /\bHIPAA[-\s]?certified\b/i,
    tip: "No HIPAA certification — do not say HIPAA-certified.",
  },
];

/** Explicit roots — avoid bare `README.md` globs that match every package README. */
const SCAN_ROOTS = [
  "AGENTS.md",
  "README.md",
  "CONTRIBUTING.md",
  "apps/www/src",
  "docs/gtm",
  "docs/getting-started",
  ".cursor/rules",
  ".cursor/skills",
];

const SCAN_EXTS = new Set([".md", ".mdc", ".mdx", ".ts", ".tsx"]);

/** Paths allowed to mention banned phrases while documenting the ban. */
const ALLOWLIST_PATH_SUBSTR = [
  "docs/security/claims-ledger.md",
  "docs/gtm/publish-readiness.md",
  "docs/gtm/durable-execution-claim-path.md",
  "docs/gtm/golem-overlap-and-durability-honesty.md",
  "docs/gtm/clawql-gtm-playbook.md",
  "docs/gtm/agentready-act-positioning.md",
  "docs/benchmarks/durability-proof/",
  "scripts/check-agent-claims.mjs",
  "scripts/security/README.md",
  "AGENTS.md",
  "docs/security/README.md",
];

function isAllowlisted(rel) {
  const n = rel.replace(/\\/g, "/");
  return ALLOWLIST_PATH_SUBSTR.some((a) => n === a || n.startsWith(a));
}

function listFiles() {
  const files = [];
  const walk = (rel) => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (st.isFile()) {
      const ext = extname(rel);
      if (SCAN_EXTS.has(ext) || ["AGENTS.md", "README.md", "CONTRIBUTING.md"].includes(rel)) {
        files.push(rel.replace(/\\/g, "/"));
      }
      return;
    }
    if (!st.isDirectory()) return;
    for (const name of readdirSync(abs)) {
      if (name === "node_modules" || name === "dist" || name === ".git") continue;
      walk(join(rel, name));
    }
  };
  for (const r of SCAN_ROOTS) walk(r);
  return files.sort();
}

function lineIsProhibition(line) {
  return (
    /\b(never|not|no|don't|do not|avoid|refuse|forbidden|prefer)\b/i.test(line) &&
    /exactly[-\s]once|FedRAMP|HIPAA|RPO/i.test(line)
  );
}

function scanFile(rel) {
  if (isAllowlisted(rel)) return [];
  const abs = join(root, rel);
  if (!existsSync(abs)) return [];
  const text = readFileSync(abs, "utf8");
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (lineIsProhibition(line)) continue;
    for (const ban of BANNED) {
      if (ban.re.test(line)) {
        hits.push({
          file: rel,
          line: i + 1,
          id: ban.id,
          tip: ban.tip,
          excerpt: line.trim().slice(0, 160),
        });
      }
    }
  }
  return hits;
}

function runScan() {
  const files = listFiles();
  const hits = [];
  for (const f of files) hits.push(...scanFile(f));
  return { files: files.length, hits };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "clawql-claims-"));
  try {
    const bad = "We provide exactly once delivery and are FedRAMP-ready.\n";
    const good = "Never claim exactly once. No FedRAMP authorization.\n";
    let badHits = 0;
    let goodHits = 0;
    for (const ban of BANNED) {
      for (const line of bad.split("\n")) {
        if (lineIsProhibition(line)) continue;
        if (ban.re.test(line)) badHits++;
      }
      for (const line of good.split("\n")) {
        if (lineIsProhibition(line)) continue;
        if (ban.re.test(line)) goodHits++;
      }
    }
    if (badHits < 2) throw new Error(`self-test expected >=2 hits on bad, got ${badHits}`);
    if (goodHits !== 0) throw new Error(`self-test expected 0 hits on good, got ${goodHits}`);
    console.log("check-agent-claims self-test OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

const { files, hits } = runScan();
if (hits.length) {
  console.error(`check:agent-claims failed — ${hits.length} hit(s) in ${files} scanned file(s):\n`);
  for (const h of hits) {
    console.error(`  ${h.file}:${h.line} [${h.id}] ${h.excerpt}`);
    console.error(`    → ${h.tip}`);
  }
  process.exit(1);
}
console.log(`check:agent-claims OK (${files} files scanned)`);
