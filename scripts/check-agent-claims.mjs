#!/usr/bin/env node
/**
 * CI guard: ban mechanically-detectable product-claim phrases in agent-facing
 * and public marketing surfaces. Judgment leftovers stay in AGENTS.md (short).
 * Never name the stealth ontology product in scanned surfaces — say ClawQL's ontology layer / graph.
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
import { createHash } from "node:crypto";
import { join, extname } from "node:path";
import { tmpdir } from "node:os";

const root = join(import.meta.dirname, "..");

/**
 * SHA-256 (hex) of stealth ontology product name(s) that remain unpublished.
 * T41b lifts the pre-launch stealth hash for the public Ontologiql brand name;
 * any other stealth token hashes stay enforced here.
 */
const ONTOLOGY_PRODUCT_NAME_HASHES = new Set([
  "6f5b67bf94d2a4f2b4b40f602930cf699d6378e7546eea881181315006f924b4",
]);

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
  {
    id: "production-deployments",
    re: /\bproduction deployments?\b/i,
    tip: 'Do not claim "production deployments" without measured/shipped evidence.',
  },
  {
    id: "quantum-safe",
    re: /\bquantum[-\s]?safe\b/i,
    tip: 'Do not claim "quantum-safe" without shipped evidence.',
  },
  {
    id: "proved-claim",
    re: /\bproved\b/i,
    tip: 'Say "tested" / "modeled" / cite formal/ — do not say "proved" outside formal/.',
    skipPath: (rel) => rel.replace(/\\/g, "/").startsWith("formal/"),
  },
];

/** Explicit roots — avoid bare `README.md` globs that match every package README. */
const SCAN_ROOTS = [
  "AGENTS.md",
  "README.md",
  "CONTRIBUTING.md",
  "apps/www/src",
  "apps/docs-astro",
  "docs/gtm",
  "docs/getting-started",
  ".cursor/rules",
  ".cursor/skills",
  "skills/product",
];

const SCAN_EXTS = new Set([".md", ".mdc", ".mdx", ".ts", ".tsx"]);

/** Public docs were outside the old roots. Scan every text page there for the product name. */
const DOCS_ASTRO_EXTS = new Set([
  ".md",
  ".mdc",
  ".mdx",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".json",
  ".astro",
  ".html",
]);

const SKIP_DIR_NAMES = new Set(["node_modules", "dist", ".git", ".astro", "coverage"]);

/** Paths allowed to mention banned phrases while documenting the ban. */
const ALLOWLIST_PATH_SUBSTR = [
  "docs/security/claims-ledger.md",
  "docs/gtm/publish-readiness.md",
  "docs/gtm/durable-execution-claim-path.md",
  "docs/gtm/golem-overlap-and-durability-honesty.md",
  "docs/gtm/clawql-gtm-playbook.md",
  "docs/gtm/agentready-act-positioning.md",
  "docs/benchmarks/durability-proof/",
  "docs/design/agent-text-",
  "scripts/check-agent-claims.mjs",
  "scripts/security/README.md",
  "AGENTS.md",
  "docs/security/README.md",
  "skills/product/README.md",
  // T09 requires this install page to print the customer runner command.
  "docs/getting-started/ontologiql-runner.md",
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
      const normalized = rel.replace(/\\/g, "/");
      const docsAstro =
        normalized === "apps/docs-astro" || normalized.startsWith("apps/docs-astro/");
      if (
        (docsAstro ? DOCS_ASTRO_EXTS.has(ext) : SCAN_EXTS.has(ext)) ||
        ["AGENTS.md", "README.md", "CONTRIBUTING.md"].includes(rel)
      ) {
        files.push(normalized);
      }
      return;
    }
    if (!st.isDirectory()) return;
    for (const name of readdirSync(abs)) {
      if (SKIP_DIR_NAMES.has(name)) continue;
      walk(join(rel, name));
    }
  };
  for (const r of SCAN_ROOTS) walk(r);
  return files.sort();
}

function lineIsProhibition(line) {
  return (
    /\b(never|not|no|don't|do not|avoid|refuse|forbidden|prefer|without evidence)\b/i.test(line) &&
    /exactly[-\s]once|FedRAMP|HIPAA|RPO|production deployment|quantum|proved|ontology product|IdP/i.test(
      line
    )
  );
}

function tokenHash(tok) {
  return createHash("sha256").update(tok.toLowerCase()).digest("hex");
}

/**
 * Expand identifiers so compounds like name-rust / NAME_PUBLISHABLE_ROW
 * also yield the stem for hashing (whole token + `-`/`_` parts).
 */
function expandTokenParts(tok) {
  const parts = [tok];
  for (const p of tok.split(/[-_]/)) {
    if (p.length >= 4) parts.push(p);
  }
  return parts;
}

function tokenMatchesOntologyProduct(tok, hashes = ONTOLOGY_PRODUCT_NAME_HASHES) {
  return expandTokenParts(tok).some((p) => hashes.has(tokenHash(p)));
}

/** Detect stealth product name via token hashes (never store plaintext here). */
function findOntologyProductHits(text, rel, hashes = ONTOLOGY_PRODUCT_NAME_HASHES) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (lineIsProhibition(line)) continue;
    const tokens = line.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) || [];
    for (const tok of tokens) {
      if (tokenMatchesOntologyProduct(tok, hashes)) {
        hits.push({
          file: rel,
          line: i + 1,
          id: "ontology-product-name",
          tip: "Never name the ontology product publicly — say Ontologiql's ontology layer / graph.",
          excerpt: line.trim().slice(0, 160),
        });
        break;
      }
    }
  }
  return hits;
}

/** IdP (identity provider abbreviation) appearing near IDP (document processing). */
function findIdpNearIdpHits(text, rel) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const window = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).join("\n");
    if (lineIsProhibition(window)) continue;
    const hasIdP = /\bIdP\b/.test(window);
    const hasIDP = /\bIDP\b/.test(window);
    if (hasIdP && hasIDP) {
      hits.push({
        file: rel,
        line: i + 1,
        id: "idp-near-idp",
        tip: 'Spell out "identity provider" instead of IdP next to IDP (intelligent document processing).',
        excerpt: lines[i].trim().slice(0, 160),
      });
      // one hit per window cluster
      i += 1;
    }
  }
  return hits;
}

function scanFile(rel) {
  if (isAllowlisted(rel)) return [];
  const abs = join(root, rel);
  if (!existsSync(abs)) return [];
  const text = readFileSync(abs, "utf8");
  const hits = [];
  const docsAstro = rel === "apps/docs-astro" || rel.startsWith("apps/docs-astro/");
  if (!docsAstro) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (lineIsProhibition(line)) continue;
      for (const ban of BANNED) {
        if (ban.skipPath?.(rel)) continue;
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
    hits.push(...findIdpNearIdpHits(text, rel));
  }
  hits.push(...findOntologyProductHits(text, rel));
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
    const bad =
      "We provide exactly once delivery and are FedRAMP-ready with production deployments that are quantum-safe and proved.\n";
    const good =
      "Never claim exactly once. No FedRAMP authorization. No production deployments without evidence.\n";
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
    if (ONTOLOGY_PRODUCT_NAME_HASHES.has(tokenHash("not-the-product-name-zzzz"))) {
      throw new Error("hash set unexpectedly matched filler token");
    }
    if (badHits < 4) throw new Error(`self-test expected >=4 hits on bad, got ${badHits}`);
    if (goodHits !== 0) throw new Error(`self-test expected 0 hits on good, got ${goodHits}`);
    const stem = "stealthprod";
    const testHashes = new Set([tokenHash(stem)]);
    if (!tokenMatchesOntologyProduct(`${stem}-rust`, testHashes)) {
      throw new Error("expected hyphenated compound to match ontology-product hash");
    }
    if (!tokenMatchesOntologyProduct(`${stem.toUpperCase()}_PUBLISHABLE_ROW`, testHashes)) {
      throw new Error("expected underscored compound to match ontology-product hash");
    }
    if (tokenMatchesOntologyProduct("unrelated-rust-crate", testHashes)) {
      throw new Error("unexpected match on unrelated compound");
    }
    const compoundHits = findOntologyProductHits(`See ${stem}-rust adapter.\n`, "tmp.md", testHashes);
    if (!compoundHits.length)
      throw new Error("expected ontology hit from hyphenated form in prose");
    // IdP near IDP
    const idpHits = findIdpNearIdpHits("IDP pipeline uses the broker IdP.\n", "tmp.md");
    if (!idpHits.length) throw new Error("expected IdP-near-IDP hit");
    console.log("check-agent-claims self-test OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

function checkTierCClaimCopies() {
  const sourcePath = join(root, "docs/benchmarks/durability-proof/tier-c-claim.json");
  const source = JSON.parse(readFileSync(sourcePath, "utf8"));
  const claim = String(source.claim ?? "");
  const missing = [];
  for (const rel of source.requiredIn ?? []) {
    const text = readFileSync(join(root, rel), "utf8");
    if (rel.endsWith("durability-benchmarks.ts")) {
      const importsSource = text.includes("tier-c-claim.json") && text.includes("tierCClaim.claim");
      if (!importsSource) missing.push(rel);
      continue;
    }
    if (!text.includes(claim)) missing.push(rel);
  }
  if (!claim || missing.length) {
    console.error(
      "check:agent-claims failed — Tier C claim copies drifted from tier-c-claim.json:"
    );
    for (const rel of missing) console.error(`  ${rel}`);
    process.exit(1);
  }
}

checkTierCClaimCopies();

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
