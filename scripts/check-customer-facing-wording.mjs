#!/usr/bin/env node
/**
 * CI guard: forbid internal engineering tokens and legacy brand copy ("ClawQL")
 * in customer-visible surfaces (marketing site, managed console UI, manifests,
 * transactional emails, Stripe product copy, docs chrome, and CLI help text).
 *
 * Scans quoted string literals, JSX/Astro text nodes, and manifest text fields.
 * Comments and non-UI paths (tests, e2e fixtures) are out of scope.
 *
 * Run: npm run check:customer-facing-wording
 * Self-test: node scripts/check-customer-facing-wording.mjs --self-test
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

const root =
  process.env.CLAWQL_WORDING_SCAN_ROOT?.trim() ||
  join(dirname(fileURLToPath(import.meta.url)), "..");

/** @type {{ id: string, re: RegExp, tip: string, skipHarnessAllowlist?: boolean }[]} */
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
    skipHarnessAllowlist: true,
  },
];

/**
 * Legacy brand rules (T41b): customer-facing pages, emails, manifests, Stripe
 * display names, docs chrome, and CLI help text must say "Ontologiql", show
 * `ontologiql` CLI commands, and use `ontologiql.com` addresses, apart from
 * the explicit technical allowlist below.
 */
const LEGACY_BRAND_BANS = [
  {
    id: "legacy-brand-name",
    re: /\bClawQL\b/,
    tip: 'Use "Ontologiql" in customer-facing text. Only explicit allowlisted tokens ("built on ClawQL", package names, CLAWQL_* settings, ~/.ClawQL paths, and GitHub repo URLs) may retain ClawQL.',
  },
  {
    id: "legacy-brand-domain",
    re: /\b(?:cloud\.|docs\.|www\.)?clawql\.com\b/i,
    tip: "Use ontologiql.com / cloud.ontologiql.com / docs.ontologiql.com in customer-facing text.",
  },
  {
    id: "legacy-cli-command",
    re: /\bclawql\s+(?:onboard|init|doctor|security|secrets|mcp-config|sources|toolkit|resume|release|ontology|memory|state|sync|sandbox|network|runner|inference|payments|gateway|streams|operator|surveillance)\b/,
    tip: 'Show "ontologiql <command>" in customer-facing CLI help text and docs.',
  },
];

/**
 * Explicit allowlist of fragments that may retain "ClawQL" inside a scanned
 * string (T41b): attribution ("built on ClawQL" / "powered by ClawQL"), npm
 * package names, CLAWQL_* setting/env var names, local ~/.ClawQL paths,
 * GitHub repo URLs, and Kubernetes CRD kind names.
 */
const LEGACY_BRAND_ALLOWLIST_PATTERNS = [
  /\b(?:built\s+on|powered\s+by)\s+ClawQL\b/gi,
  /https?:\/\/(?:raw\.githubusercontent\.com|github\.com)\/danielsmithdevelopment\/ClawQL[^\s"'`)\]]*/g,
  /\bdanielsmithdevelopment\/ClawQL\b/g,
  /https?:\/\/(?:www\.)?npmjs\.com\/package\/clawql-[a-z0-9-]+/gi,
  /\bCLAWQL_[A-Z0-9_]+\b/g,
  /\bclawql-[a-z0-9-]+\b/g,
  /~\/\.ClawQL[^\s"'`]*/g,
  /\.ClawQL\b/g,
  /\bClawQL-logo\.jpeg\b/g,
  /\bClawQLInstance\b/g,
  /\b(?:docs|scripts|packages)\/[^\s"'`)]+/g,
  /\b(?:clawql\.env|clawql\.local|clawql\.localhost|clawql\.cloudflare\.pay)\b/g,
];

function stripAllowlistedLegacyBrand(text) {
  let out = text;
  for (const re of LEGACY_BRAND_ALLOWLIST_PATTERNS) {
    out = out.replace(re, "");
  }
  return out;
}

const SCAN_ROOTS = [
  "apps/www/src",
  "apps/dashboard/src/components",
  "apps/dashboard/src/app/layout.tsx",
  "apps/dashboard/public/manifest.webmanifest",
  "packages/clawql-payments/src/credits/invite-email.ts",
  "packages/clawql-payments/src/credits/team-invite-email.ts",
  "packages/clawql-payments/src/stripe/stripe-catalog-service.ts",
  "packages/clawql-payments/src/credits/hateoas-html.ts",
  "packages/clawql-payments/src/credits/hateoas-http.ts",
  "packages/clawql-payments/src/provisioning/dashboard-html.ts",
  "src/onboarding/cli.ts",
  "src/onboarding/doctor.ts",
  "apps/docs-astro/src/layouts/DocsLayout.astro",
  "apps/docs-astro/src/lib/site.ts",
  "apps/docs-astro/public/site.webmanifest",
];

const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".astro", ".webmanifest"]);

/**
 * Benchmark methodology pages may mention "harness" (and CLI/engineering help
 * files like cli.ts / doctor.ts also describe local harness profiles).
 * Legacy brand ("ClawQL") is STILL enforced on these files.
 */
const HARNESS_ALLOWLIST_EXACT = new Set([
  "apps/www/src/lib/harness2-gate-adversarial.ts",
  "apps/www/src/lib/gateway-benchmarks.ts",
  "apps/www/src/lib/governance-benchmarks.ts",
  "apps/www/src/lib/program-density-benchmarks.ts",
  "apps/www/src/lib/durability-benchmarks.ts",
  "apps/www/src/lib/dominance-roadmap.ts",
  "apps/www/src/lib/security-suite-roadmap.ts",
  "apps/www/src/components/sections/benchmarks-landing.tsx",
  "src/onboarding/cli.ts",
  "src/onboarding/doctor.ts",
]);

/** Dedicated redirect modules that must reference legacy hostnames by design. */
const REDIRECT_ALLOWLIST_EXACT = new Set([
  "apps/www/src/lib/legacy-www-host.ts",
  "apps/dashboard/src/lib/managed/legacy-cloud-host.ts",
]);

/**
 * CLI/internal files where only the legacy-brand-name check applies (internal
 * engineering words such as "wired" or "harness" appear in operator CLI help).
 */
const BRAND_ONLY_FILES = new Set([
  "src/onboarding/cli.ts",
  "src/onboarding/doctor.ts",
  "packages/clawql-payments/src/stripe/stripe-catalog-service.ts",
  "packages/clawql-payments/src/credits/invite-email.ts",
  "packages/clawql-payments/src/credits/team-invite-email.ts",
  "packages/clawql-payments/src/credits/hateoas-html.ts",
  "packages/clawql-payments/src/credits/hateoas-http.ts",
  "packages/clawql-payments/src/provisioning/dashboard-html.ts",
]);

function isExcludedPath(rel) {
  const n = rel.replace(/\\/g, "/");
  if (n.includes(".test.") || n.includes("/__tests__/") || n.includes("/test-utils/")) return true;
  if (n.includes("/e2e/")) return true;
  return REDIRECT_ALLOWLIST_EXACT.has(n);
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

/**
 * True when a `/` at `pos` starts a JS/TS regex literal rather than division.
 */
function startsRegexLiteral(src, pos) {
  let k = pos - 1;
  while (k >= 0 && (src[k] === " " || src[k] === "\t" || src[k] === "\r" || src[k] === "\n")) {
    k -= 1;
  }
  if (k < 0) return true;
  const prev = src[k];
  if ("(=,:[!&|?{};".includes(prev)) return true;
  const tail = src.slice(Math.max(0, k - 7), k + 1);
  return /\b(?:return|case|throw|in|of|typeof|void|delete|new)$/.test(tail);
}

/** Advance past a JS/TS regex literal starting at `start` (returns index after closing `/flags`). */
function scanRegexLiteral(src, start) {
  let pos = start + 1;
  let inClass = false;
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === "\n") return start + 1; // not a valid regex literal
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      pos += 1;
      while (pos < src.length && /[a-z]/i.test(src[pos])) pos += 1;
      return pos;
    }
    pos += 1;
  }
  return start + 1;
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
    // keep regex literals intact so quotes inside /"/g do not open strings
    if (src[i] === "/" && startsRegexLiteral(src, i)) {
      const end = scanRegexLiteral(src, i);
      out += src.slice(i, end);
      i = end;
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

/** Extract visible text fields from a JSON webmanifest file. */
function extractManifestChunks(src) {
  const chunks = [];
  const fieldRe = /"(name|short_name|description)"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let m;
  while ((m = fieldRe.exec(src))) {
    chunks.push({ text: m[2], index: m.index });
  }
  return chunks;
}

/**
 * Collect customer-visible chunks: quoted literals + JSX/HTML text between tags.
 * Uses a single-pass scanner that handles nested template expressions `${...}`
 * so quotes inside `${...}` never desync string boundaries.
 * Skips import/from path strings and require() paths.
 */
function extractVisibleChunks(src, rel = "") {
  if (extname(rel) === ".webmanifest") {
    return extractManifestChunks(src);
  }
  const stripped = stripComments(src);
  const chunks = [];

  const isImportPathBefore = (idx) => {
    const before = stripped.slice(Math.max(0, idx - 40), idx);
    return /\b(?:from|import|require)\s*$/.test(before) || /import\s*\(\s*$/.test(before);
  };

  let i = 0;
  const scanTemplate = (start) => {
    let segStart = start + 1;
    let pos = start + 1;
    while (pos < stripped.length) {
      if (stripped[pos] === "\\") {
        pos += 2;
        continue;
      }
      if (stripped[pos] === "`") {
        if (pos > segStart) {
          chunks.push({ text: stripped.slice(segStart, pos), index: segStart });
        }
        return pos + 1;
      }
      if (stripped[pos] === "$" && stripped[pos + 1] === "{") {
        if (pos > segStart) {
          chunks.push({ text: stripped.slice(segStart, pos), index: segStart });
        }
        pos += 2;
        let depth = 1;
        while (pos < stripped.length && depth > 0) {
          const ch = stripped[pos];
          if (ch === '"' || ch === "'") {
            pos = scanQuoted(pos, ch);
            continue;
          }
          if (ch === "`") {
            pos = scanTemplate(pos);
            continue;
          }
          if (ch === "{") depth += 1;
          else if (ch === "}") depth -= 1;
          pos += 1;
        }
        segStart = pos;
        continue;
      }
      pos += 1;
    }
    return pos;
  };

  const scanQuoted = (start, q) => {
    let pos = start + 1;
    while (pos < stripped.length) {
      if (stripped[pos] === "\\") {
        pos += 2;
        continue;
      }
      if (stripped[pos] === q) {
        if (!isImportPathBefore(start)) {
          chunks.push({ text: stripped.slice(start + 1, pos), index: start });
        }
        return pos + 1;
      }
      pos += 1;
    }
    return pos;
  };

  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === "/" && startsRegexLiteral(stripped, i)) {
      i = scanRegexLiteral(stripped, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuoted(i, ch);
      continue;
    }
    if (ch === "`") {
      i = scanTemplate(i);
      continue;
    }
    i += 1;
  }

  // JSX / HTML text nodes: >text< (only in JSX / Astro files so TS `=>` / generics aren't misparsed)
  const ext = extname(rel);
  if (ext === ".tsx" || ext === ".jsx" || ext === ".astro" || !ext) {
    const jsxRe = />([^<{][^<]*?)</g;
    let m;
    while ((m = jsxRe.exec(stripped))) {
      const text = m[1].trim();
      if (!text) continue;
      chunks.push({ text, index: m.index });
    }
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

function resolveImportPath(fromRel, spec) {
  if (!spec.startsWith(".")) return null;
  const base = join(dirname(fromRel), spec);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`];
  for (const candidate of candidates) {
    const abs = join(root, candidate);
    if (existsSync(abs) && statSync(abs).isFile()) return candidate.replace(/\\/g, "/");
  }
  return null;
}

function exportedStringConstants(src) {
  const values = new Map();
  const re = /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(["'`])((?:\\.|(?!\2).)*)\2/g;
  let m;
  while ((m = re.exec(src))) {
    values.set(m[1], m[3]);
  }
  return values;
}

function importedStringValues(rel, src) {
  const values = [];
  const importRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/g;
  let m;
  while ((m = importRe.exec(src))) {
    const target = resolveImportPath(rel, m[2]);
    if (!target) continue;
    const exported = exportedStringConstants(readFileSync(join(root, target), "utf8"));
    const withoutImports = src.replace(
      /import\s+(?:type\s+)?\{[^}]+\}\s+from\s+["'][^"']+["']/g,
      ""
    );
    for (const part of m[1].split(",")) {
      const bits = part.trim().split(/\s+as\s+/);
      const imported = bits[0]?.trim();
      const local = (bits[1] ?? bits[0])?.trim();
      if (!imported || !local || !exported.has(imported)) continue;
      if (!new RegExp(`\\b${local}\\b`).test(withoutImports)) continue;
      values.push({ text: exported.get(imported), index: m.index });
    }
  }
  return values;
}

function scanFile(rel) {
  const n = rel.replace(/\\/g, "/");
  if (isExcludedPath(n)) return [];
  const abs = join(root, n);
  const src = readFileSync(abs, "utf8");
  const chunks = [...extractVisibleChunks(src, n), ...importedStringValues(n, src)];
  const hits = [];
  const allowHarness = HARNESS_ALLOWLIST_EXACT.has(n);
  const brandOnly = BRAND_ONLY_FILES.has(n);

  for (const chunk of chunks) {
    if (!brandOnly) {
      for (const ban of BANNED) {
        if (ban.skipHarnessAllowlist && allowHarness) continue;
        if (ban.re.test(chunk.text)) {
          hits.push({
            file: n,
            line: lineNumberAt(src, chunk.index),
            id: ban.id,
            tip: ban.tip,
            excerpt: chunk.text.replace(/\s+/g, " ").trim().slice(0, 160),
          });
        }
      }
    }
    const brandText = stripAllowlistedLegacyBrand(chunk.text);
    for (const ban of LEGACY_BRAND_BANS) {
      if (ban.re.test(brandText)) {
        hits.push({
          file: n,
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
        '  const reason = "not wired for go-live — needs evidence BFF (demo) on ClawQL Cloud";',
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
        '  const reason = "Ontologiql (built on ClawQL) — Coming soon. Install clawql-mcp and set CLAWQL_HOME under ~/.ClawQL.";',
        '  const repo = "https://github.com/danielsmithdevelopment/ClawQL";',
        "  return <p>Enterprise SLA available on request. {repo}</p>",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );

    const badSrc = readFileSync(badPath, "utf8");
    const goodSrc = readFileSync(goodPath, "utf8");
    let badHits = 0;
    let brandHits = 0;
    for (const chunk of extractVisibleChunks(badSrc, "Bad.tsx")) {
      for (const ban of BANNED) {
        if (ban.re.test(chunk.text)) badHits += 1;
      }
      for (const ban of LEGACY_BRAND_BANS) {
        if (ban.re.test(stripAllowlistedLegacyBrand(chunk.text))) brandHits += 1;
      }
    }
    let goodHits = 0;
    for (const chunk of extractVisibleChunks(goodSrc, "Good.tsx")) {
      for (const ban of BANNED) {
        if (ban.re.test(chunk.text)) goodHits += 1;
      }
      for (const ban of LEGACY_BRAND_BANS) {
        if (ban.re.test(stripAllowlistedLegacyBrand(chunk.text))) goodHits += 1;
      }
    }
    if (badHits < 6) throw new Error(`self-test expected >=6 hits on bad, got ${badHits}`);
    if (brandHits < 1) throw new Error(`self-test expected legacy-brand-name hit on ClawQL Cloud`);
    if (goodHits !== 0) throw new Error(`self-test expected 0 hits on good, got ${goodHits}`);

    // Comments must not trigger
    const commentSrc =
      '// go-live counsel TBD invented BFF wired pre-GA (demo) harness ClawQL Cloud\nexport const x = "ok"\n';
    let commentHits = 0;
    for (const chunk of extractVisibleChunks(commentSrc, "Comment.tsx")) {
      for (const ban of BANNED) {
        if (ban.re.test(chunk.text)) commentHits += 1;
      }
      for (const ban of LEGACY_BRAND_BANS) {
        if (ban.re.test(stripAllowlistedLegacyBrand(chunk.text))) commentHits += 1;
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
    "\nSee scripts/check-customer-facing-wording.mjs for the explicit allowlist."
  );
  process.exit(1);
}
console.log(`check:customer-facing-wording OK (${files} files scanned)`);
