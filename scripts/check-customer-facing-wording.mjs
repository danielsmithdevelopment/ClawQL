#!/usr/bin/env node
/**
 * CI guard: forbid internal engineering tokens in customer-visible string
 * content under the marketing site and managed console UI.
 *
 * Scans quoted string literals and JSX text nodes in .ts/.tsx/.js/.jsx.
 * Comments and non-UI paths (API routes, tests, middleware) are out of scope.
 *
 * Run: npm run check:customer-facing-wording
 * Self-test: node scripts/check-customer-facing-wording.mjs --self-test
 *
 * Allowlist (documented):
 * - This script (mentions banned tokens by design)
 * - Benchmark / methodology pages that legitimately discuss a published harness
 * - Test fixtures and e2e helpers under dashboard
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @type {{ id: string, re: RegExp, tip: string }[]} */
const BANNED = [
  {
    id: "go-live",
    re: /go-live/i,
    tip: 'Say "Coming soon" (or omit). Never expose go-live engineering status to customers.',
  },
  {
    id: "counsel",
    re: /counsel/i,
    tip: 'Prefer "lawyer" / "legal team" / "lawyer review". Keep legal drafts honest without internal counsel notes.',
  },
  {
    id: "TBD",
    re: /\bTBD\b/,
    tip: 'Do not ship TBD placeholders in customer copy — say "not published" or "available on request".',
  },
  {
    id: "invented",
    re: /invented/i,
    tip: 'Do not mention "invented" uptime or claims. Prefer "Enterprise SLA available on request."',
  },
  {
    id: "BFF",
    re: /\bBFF\b/,
    tip: 'Never name internal BFF layers in customer UI — use "Coming soon".',
  },
  {
    id: "wired",
    re: /\bwired\b/i,
    tip: 'Avoid "wired" / "not wired" engineering status. Prefer "Coming soon" or customer-ready wording.',
  },
  {
    id: "pre-GA",
    re: /pre-GA/i,
    tip: "Avoid pre-GA engineering notes. Say what is configured / not configured in plain language.",
  },
  {
    id: "(demo)",
    re: /\(demo\)/i,
    tip: 'Do not label customer toasts/actions "(demo)". Use the same success copy as live.',
  },
  {
    id: "harness",
    re: /harness/i,
    tip: 'Avoid "harness" outside allowlisted benchmark methodology pages. Prefer "test suite" / "starter" / "agent host".',
  },
];

const SCAN_ROOTS = ["apps/www/src", "apps/dashboard/src/components"];

const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".jsx"]);

/**
 * Allowlisted paths may still contain banned tokens:
 * - this script (documents the ban)
 * - *.test.* / __tests__ / test-utils / e2e (fixtures)
 * - published benchmark methodology mirrors that discuss a harness by name
 */
const ALLOWLIST_EXACT = new Set([
  "apps/www/src/lib/harness2-gate-adversarial.ts",
  "apps/www/src/lib/gateway-benchmarks.ts",
  "apps/www/src/lib/governance-benchmarks.ts",
  "apps/www/src/lib/program-density-benchmarks.ts",
  "apps/www/src/lib/durability-benchmarks.ts",
  "apps/www/src/lib/dominance-roadmap.ts",
  "apps/www/src/lib/security-suite-roadmap.ts",
  "apps/www/src/components/sections/benchmarks-landing.tsx",
]);

function isAllowlisted(rel) {
  const n = rel.replace(/\\/g, "/");
  if (n.includes(".test.") || n.includes("/__tests__/") || n.includes("/test-utils/")) return true;
  if (n.includes("/e2e/")) return true;
  return ALLOWLIST_EXACT.has(n);
}

function listFiles() {
  const files = [];
  const walk = (rel) => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (st.isFile()) {
      if (SCAN_EXTS.has(extname(rel))) files.push(rel.replace(/\\/g, "/"));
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

/** Strip block + line comments so comment prose is not scanned. */
function stripComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ".repeat(end + 2 - i);
      i = end + 2;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    // keep strings intact (including // and /* inside them)
    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const q = src[i];
      out += q;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += src[i];
    i += 1;
  }
  return out;
}

/**
 * Collect customer-visible chunks: quoted literals + JSX text between tags.
 * Skips import/from path strings and require() paths.
 */
function extractVisibleChunks(src) {
  const stripped = stripComments(src);
  const chunks = [];

  const stringRe = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g;
  let m;
  while ((m = stringRe.exec(stripped))) {
    const full = m[0];
    const before = stripped.slice(Math.max(0, m.index - 40), m.index);
    // Skip module path strings
    if (/\b(?:from|import|require)\s*$/.test(before) || /import\s*\(\s*$/.test(before)) {
      continue;
    }
    chunks.push({ text: full.slice(1, -1), index: m.index });
  }

  // JSX text nodes: >text< (not starting with {)
  const jsxRe = />([^<{][^<]*?)</g;
  while ((m = jsxRe.exec(stripped))) {
    const text = m[1].trim();
    if (!text) continue;
    chunks.push({ text, index: m.index });
  }

  return chunks;
}

function lineNumberAt(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

function scanFile(rel) {
  if (isAllowlisted(rel)) return [];
  const abs = join(root, rel);
  const src = readFileSync(abs, "utf8");
  const chunks = extractVisibleChunks(src);
  const hits = [];
  for (const chunk of chunks) {
    for (const ban of BANNED) {
      if (ban.re.test(chunk.text)) {
        hits.push({
          file: rel,
          line: lineNumberAt(src, chunk.index),
          id: ban.id,
          tip: ban.tip,
          excerpt: chunk.text.replace(/\s+/g, " ").trim().slice(0, 160),
        });
      }
    }
  }
  return hits;
}

function runScan(files = listFiles()) {
  const hits = [];
  for (const f of files) hits.push(...scanFile(f));
  return { files: files.length, hits };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "clawql-cfw-"));
  try {
    const badPath = join(dir, "Bad.tsx");
    writeFileSync(
      badPath,
      [
        "export function Bad() {",
        '  const reason = "not wired for go-live — needs evidence BFF (demo)";',
        "  return <p>Counsel confirmation pending pre-GA. TBD invented harness.</p>",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    const goodPath = join(dir, "Good.tsx");
    writeFileSync(
      goodPath,
      [
        "export function Good() {",
        '  const reason = "Coming soon";',
        "  return <p>Enterprise SLA available on request.</p>",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );

    // Temporarily scan the temp files by reading via extract + bans
    const badSrc = readFileSync(badPath, "utf8");
    const goodSrc = readFileSync(goodPath, "utf8");
    let badHits = 0;
    for (const chunk of extractVisibleChunks(badSrc)) {
      for (const ban of BANNED) {
        if (ban.re.test(chunk.text)) badHits += 1;
      }
    }
    let goodHits = 0;
    for (const chunk of extractVisibleChunks(goodSrc)) {
      for (const ban of BANNED) {
        if (ban.re.test(chunk.text)) goodHits += 1;
      }
    }
    if (badHits < 6) throw new Error(`self-test expected >=6 hits on bad, got ${badHits}`);
    if (goodHits !== 0) throw new Error(`self-test expected 0 hits on good, got ${goodHits}`);

    // Comments must not trigger
    const commentSrc =
      '// go-live counsel TBD invented BFF wired pre-GA (demo) harness\nexport const x = "ok"\n';
    let commentHits = 0;
    for (const chunk of extractVisibleChunks(commentSrc)) {
      for (const ban of BANNED) {
        if (ban.re.test(chunk.text)) commentHits += 1;
      }
    }
    if (commentHits !== 0) throw new Error(`comments should be ignored, got ${commentHits}`);

    console.log("check-customer-facing-wording self-test OK");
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
  console.error(
    `check:customer-facing-wording failed — ${hits.length} hit(s) in ${files} scanned file(s):\n`
  );
  for (const h of hits) {
    console.error(`  ${h.file}:${h.line} [${h.id}] ${h.excerpt}`);
    console.error(`    → ${h.tip}`);
  }
  console.error(
    "\nAllowlisted benchmark methodology pages may still use harness; see scripts/check-customer-facing-wording.mjs."
  );
  process.exit(1);
}
console.log(`check:customer-facing-wording OK (${files} files scanned)`);
