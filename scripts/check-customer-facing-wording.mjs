#!/usr/bin/env node
/**
 * CI guard: forbid internal engineering tokens in customer-visible surfaces,
 * and forbid legacy brand copy ("ClawQL" / `clawql <cmd>`) on the console,
 * manifest, transactional emails, payment HTML, Stripe product display names,
 * and CLI help surfaces covered by T41b (PR A).
 *
 * Public marketing site (`apps/www/src`) stays on the previous public addresses
 * until the public site/docs cutover PR (PR B).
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

/** Marketing site stays on the previous public addresses until PR B (public site/docs cutover). */
const WWW_NEW_ADDRESS = {
  id: "www-new-address",
  re: /(?:cloud\.)?ontologiql\.com|docs\.ontologiql\.com/i,
  tip: "Leave apps/www on the previous address until the public site/docs cutover PR. Do not import the new host into the marketing site.",
};

/**
 * Legacy brand rules for console, manifest, emails, payment HTML, Stripe
 * display names, and CLI help surfaces (PR A).
 */
const LEGACY_BRAND_BANS = [
  {
    id: "legacy-brand-name",
    re: /\bClawQL\b/,
    tip: 'Use "Ontologiql" in customer-facing text. Only explicit allowlisted tokens ("built on ClawQL", package names, CLAWQL_* settings, ~/.ClawQL paths, and GitHub repo URLs) may retain ClawQL.',
  },
  {
    id: "legacy-cli-command",
    re: /\bclawql\s+(?:onboard|init|doctor|security|secrets|mcp-config|sources|toolkit|resume|release|ontology|memory|state|sync|sandbox|network|runner|inference|payments|gateway|streams|operator|surveillance)\b/,
    tip: 'Show "ontologiql <command>" in customer-facing CLI help text and UI.',
  },
];

/** Explicit allowlist of technical/attribution tokens that may retain "ClawQL". */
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
];

const SCAN_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".webmanifest"]);

/** Benchmark methodology pages that may discuss a harness by name. */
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

/** Console/CLI/payments files where legacy-brand-name & legacy-cli-command apply (PR A). */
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
  return false;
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

function scanRegexLiteral(src, start) {
  let pos = start + 1;
  let inClass = false;
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === "\n") return start + 1;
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
    if (src[i] === "/" && startsRegexLiteral(src, i)) {
      const end = scanRegexLiteral(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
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
 * Collect customer-visible chunks: quoted literals + JSX text between tags.
 * Handles nested template expressions `${...}` and regex literals cleanly.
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

  let i = 0;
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

  const ext = extname(rel);
  if (ext === ".tsx" || ext === ".jsx" || !ext) {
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
  const isWww = n.startsWith("apps/www/");
  const brandOnly = BRAND_ONLY_FILES.has(n);

  if (isWww && ALLOWLIST_EXACT.has(n)) return [];

  for (const chunk of chunks) {
    if (!brandOnly) {
      const bans = isWww ? [...BANNED, WWW_NEW_ADDRESS] : BANNED;
      for (const ban of bans) {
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
    if (!isWww) {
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
