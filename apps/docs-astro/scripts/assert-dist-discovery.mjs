/**
 * CI asserts for docs-astro dist/: discovery files, Link target resolution,
 * markdown pass-through rules, and absence of dropped Worker leftovers.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const dist = path.join(appRoot, "dist");
const functionsDir = path.join(appRoot, "functions");
const require = createRequire(import.meta.url);

function fail(msg) {
  console.error(`assert-dist-discovery: ${msg}`);
  process.exit(1);
}

function mustExist(rel) {
  const abs = path.join(dist, rel);
  if (!fs.existsSync(abs)) fail(`missing dist/${rel}`);
}

function mustNotExist(rel) {
  const abs = path.join(dist, rel);
  if (fs.existsSync(abs)) fail(`stale file should not ship: dist/${rel}`);
}

// --- Functions edge ---
if (!fs.existsSync(path.join(functionsDir, "[[path]].ts"))) {
  fail("missing functions/[[path]].ts");
}
if (!fs.existsSync(path.join(functionsDir, "api/v1.ts"))) {
  fail("missing functions/api/v1.ts");
}
if (!fs.existsSync(path.join(functionsDir, "link-header.ts"))) {
  fail("missing functions/link-header.ts");
}
if (!fs.existsSync(path.join(functionsDir, "markdown-negotiate.ts"))) {
  fail("missing functions/markdown-negotiate.ts");
}
if (fs.existsSync(path.join(functionsDir, "_middleware.ts"))) {
  fail("functions/_middleware.ts must not exist (headers live in _headers + _routes.json)");
}
mustExist("_routes.json");
mustExist("_headers");
{
  const headers = fs.readFileSync(path.join(dist, "_headers"), "utf8");
  if (!headers.includes("! Cache-Control")) {
    fail("_headers missing ! Cache-Control clears (prevents comma-merged Cache-Control)");
  }
  if (
    !headers.includes("https://:project.pages.dev/*") ||
    !/X-Robots-Tag:\s*noindex/i.test(headers)
  ) {
    fail(
      "_headers missing host-specific pages.dev X-Robots-Tag: noindex (static paths bypass Functions)",
    );
  }
}

// --- Core discovery ---
for (const rel of [
  ".well-known/agent-skills/clawql-vault-memory",
  ".well-known/agent-skills/index.json",
  ".well-known/agent-card.json",
  ".well-known/acp.json",
  ".well-known/api-catalog",
  ".well-known/mcp/server-card.json",
  ".well-known/oauth-protected-resource",
  ".well-known/payments.json",
  ".well-known/link-targets.json",
  "agent-markdown.json",
  "auth.md",
  "AGENTS.md",
  "llms.txt",
  "llms-full.txt",
  "skill.md",
  "openapi.json",
  "api/health",
  "sitemap-index.xml",
  "sitemap.xml",
]) {
  mustExist(rel);
}

mustNotExist(".well-known/oauth-authorization-server");
mustNotExist(".well-known/openid-configuration");
mustNotExist(".well-known/ucp");

const headers = fs.readFileSync(path.join(dist, "_headers"), "utf8");
if (!headers.includes("application/linkset+json")) {
  fail("_headers missing linkset content-type");
}
if (!headers.includes('rel="api-catalog"')) {
  fail("_headers missing api-catalog Link");
}
if (!headers.includes("rel=\"sitemap\"") && !headers.includes('rel="sitemap"')) {
  fail("_headers missing sitemap Link");
}

const authMd = fs.readFileSync(path.join(dist, "auth.md"), "utf8");
if (!authMd.includes("oauth-protected-resource")) {
  fail("auth.md missing protected-resource discovery");
}

const skills = require(path.join(dist, ".well-known/agent-skills/index.json"));
if (!Array.isArray(skills.skills) || !skills.skills.length) {
  fail("agent-skills/index.json empty");
}

const card = require(path.join(dist, ".well-known/agent-card.json"));
if (!card.name || !card.skillsUrl) fail("agent-card incomplete");
if (!card.version || card.version === "0.0.0") fail(`bad agent-card version ${card.version}`);

const map = require(path.join(dist, "agent-markdown.json"));
if (typeof map !== "object" || !Object.keys(map).length) {
  fail("agent-markdown.json empty");
}

const health = JSON.parse(fs.readFileSync(path.join(dist, "api/health"), "utf8"));
if (health.status !== "ok") fail("api/health status");
if (!String(health.note || "").toLowerCase().includes("docs-site")) {
  fail("api/health should disclose docs-site scope (not gateway health)");
}

// --- Resolve every Link relative target ---
const targets = JSON.parse(
  fs.readFileSync(path.join(dist, ".well-known/link-targets.json"), "utf8"),
).relative;
if (!Array.isArray(targets) || !targets.length) fail("link-targets.json empty");
for (const t of targets) {
  const rel = t.replace(/^\//, "");
  mustExist(rel);
}

// --- Markdown pass-through: import the real Function module (no duplicated rules) ---
const negotiatePath = path.join(functionsDir, "markdown-negotiate.ts");
const { normalizePath, shouldPassThroughForMarkdown } = await import(
  pathToFileURL(negotiatePath).href
);

const cases = [
  ["/", false],
  ["/agent-setup", false],
  ["/auth.md", true],
  ["/AGENTS.md", true],
  ["/llms.txt", true],
  ["/openapi.json", true],
  ["/.well-known/api-catalog", true],
  ["/api/health", true],
  ["/api/v1", true],
];
for (const [p, expectPass] of cases) {
  const got = shouldPassThroughForMarkdown(normalizePath(p));
  if (got !== expectPass) {
    fail(`pass-through(${p}) expected ${expectPass} got ${got}`);
  }
}

// Simulate: Accept markdown on /auth.md must NOT use map (no /auth.md key required).
if (map["/auth.md"]) {
  console.warn("note: map unexpectedly has /auth.md key (ok but unused for .md pass-through)");
}
if (!map["/"] && !map["/agent-setup"]) {
  fail("agent-markdown map missing page keys for negotiation smoke");
}

console.log("assert-dist-discovery: ok");
