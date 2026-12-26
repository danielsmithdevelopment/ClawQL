/**
 * Sync canonical Markdown under docs/ into Astro content collections.
 *
 * Source of truth: repo docs/*.md
 * Destination: apps/docs-astro/src/content/docs/<route>.mdx
 *
 * Run: npm run sync:docs --prefix apps/docs-astro
 * Wired into prebuild; CI fails if the committed content drifts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findMonorepoRoot } from "./lib/find-monorepo-root.mjs";
import { GH_MAIN, prepareMdxBody, rewriteDocLinks } from "./lib/rewrite-doc-links.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const astroRoot = path.resolve(__dirname, "..");
const contentRoot = path.join(astroRoot, "src/content/docs");
const repoRoot = findMonorepoRoot(astroRoot);

if (!repoRoot) {
  console.error("sync-docs-sources: monorepo root not found (expected docs/mcp + apps/docs-astro)");
  process.exit(1);
}

/**
 * Single-file pages: docs/ source → Astro content path (no .mdx suffix).
 * Omits hash-only destinations and hub pages that are not full-body mirrors
 * (architecture hub, plugins hub anchors).
 */
const SYNC_PAGES = [
  ["docs/vision/clawql-idp-platform.md", "vision/idp-platform"],
  ["docs/vision/clawql-vision-roadmap.md", "vision/roadmap"],
  ["docs/vision/clawql-hybrid-decentralized-github-alternative.md", "vision/immutable-releases"],
  // docs/presentations/clawql-slides.md is archived; /vision/slide-deck is hand-maintained.
  [
    "docs/contributing/clawql-contributor-technical-specification.md",
    "contributing/technical-specification",
  ],
  ["docs/deployment/clawql-deployment-operations-guide.md", "deployment/operations-guide"],
  ["docs/getting-started/getting-started-for-teams.md", "getting-started/for-teams"],
  ["docs/getting-started/inference.md", "getting-started/inference"],
  ["docs/getting-started/local-inference.md", "getting-started/local-inference"],
  ["docs/getting-started/custom-sources.md", "getting-started/custom-sources"],
  ["docs/getting-started/immutable-releases.md", "getting-started/immutable-releases"],
  ["docs/getting-started/migrate-to-8.0.md", "getting-started/migrate-to-8.0"],
  ["docs/getting-started/cloud.md", "getting-started/cloud"],
  ["docs/getting-started/ontologiql-runner.md", "getting-started/ontologiql-runner"],
  ["docs/getting-started/agent-setup.md", "agent-setup"],
  ["docs/design/operator-target-architecture.md", "design/operator-target-architecture"],
  ["docs/ouroboros/daos-unified-architecture-specification-v2.7.md", "ouroboros/daos"],
  ["docs/ouroboros/daos-coordination-layer-specification.md", "ouroboros/specification"],
  ["docs/ouroboros/daos-build-plan-v2.7.1.md", "ouroboros/build-plan"],
  ["docs/architecture/zero-trust-agentic-fabric.md", "architecture/agentic-fabric"],
  ["docs/architecture/clawql-token-efficiency.md", "architecture/token-efficiency"],
  ["docs/architecture/enterprise-ontology.md", "architecture/enterprise-ontology"],
  ["docs/specs/cq-extensions/README.md", "specs/cq-extensions"],
  ["docs/specs/cq-extensions/cqe.md", "specs/cq-extensions/cqe"],
  ["docs/specs/cq-extensions/cqm.md", "specs/cq-extensions/cqm"],
  ["docs/specs/cq-extensions/cqk.md", "specs/cq-extensions/cqk"],
  ["docs/specs/cq-extensions/cqw.md", "specs/cq-extensions/cqw"],
  [
    "docs/specs/memory/memory-recall-structured-filter-v0.1.md",
    "specs/memory/memory-recall-structured-filter",
  ],
  ["docs/specs/ontology/legal-domain-v0.1.md", "specs/ontology/legal-domain"],
  [
    "docs/specs/classifier/fast-decision-routing-closeout-v0.4.md",
    "specs/classifier/fast-decision-routing-closeout",
  ],
  ["docs/specs/network/clawql-network-v0.1.md", "specs/network/clawql-network"],
  ["docs/agents/clawql-agents-spec-v0.1.md", "agents/clawql-agents"],
  ["docs/inference/clawql-inference.md", "inference/clawql-inference"],
  ["docs/payments/clawql-payments.md", "payments/clawql-payments"],
  ["docs/surveillance/clawql-surveillance.md", "surveillance/clawql-surveillance"],
  ["docs/streams/clawql-streams.md", "streams/clawql-streams"],
  ["docs/streams/clawql-celld.md", "streams/clawql-celld"],
  ["docs/streams/streams-celld-evidence.md", "streams/streams-celld-evidence"],
  ["docs/streams/aws-celld-burst.md", "streams/aws-celld-burst"],
  ["docs/streams/clawql-cellrt.md", "streams/clawql-cellrt"],
  ["docs/streams/clawql-tee.md", "streams/clawql-tee"],
  ["docs/streams/clawql-tee-airgap-audit.md", "streams/clawql-tee-airgap-audit"],
  ["docs/streams/clawql-qr-stream-transport.md", "streams/clawql-qr-stream-transport"],
  ["docs/streams/clawql-durable-objects.md", "streams/clawql-durable-objects"],
  ["docs/government/clawql-government.md", "government/clawql-government"],
  ["docs/mcp/mcp-api-adapter.md", "mcp/mcp-api-adapter"],
  ["docs/mcp/mcp-ui.md", "mcp/mcp-ui"],
  ["docs/mcp/protocol-fabric.md", "mcp/protocol-fabric"],
  ["docs/security/clawql-defense-in-depth-security-guide.md", "security/defense-in-depth"],
];

function yamlEscape(value) {
  if (/[:#{}[\],&*?|>!%@`]/.test(value) || value.includes("\n") || value.includes('"')) {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return value;
}

function extractTitle(md, fallback) {
  const h1 = md.match(/^#\s+(.+)$/m);
  if (h1) return h1[1].replace(/[*_`]/g, "").trim();
  return fallback;
}

function extractDescription(md, title) {
  const lines = md
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.startsWith("#") &&
        !l.startsWith("---") &&
        !l.startsWith("|") &&
        !l.startsWith("```")
    );
  const para = lines.find((l) => l.length > 40 && !l.startsWith("-") && !l.startsWith("*"));
  if (para) {
    return para.replace(/[*_`[\]]/g, "").slice(0, 220);
  }
  return `${title} — Ontologiql documentation`;
}

function formatAstroDoc(body, fallbackTitle) {
  let prose = body.trim();
  if (prose.startsWith("---")) {
    const end = prose.indexOf("\n---", 3);
    if (end !== -1) prose = prose.slice(end + 4).trimStart();
  }
  // Drop Next-era wrapper export if a source still has it.
  prose = prose.replace(/\nexport function wrapper\([\s\S]*$/, "").trimEnd();
  prose = prose.replace(/https:\/\/docs\.(?:clawql|ontologiql)\.com\//g, "/");
  const title = extractTitle(prose, fallbackTitle);
  const description = extractDescription(prose, title);
  return `---\ntitle: ${yamlEscape(title)}\ndescription: ${yamlEscape(description)}\n---\n\n${prose}\n`;
}

function writeDoc(relPath, markdown) {
  const out = path.join(contentRoot, `${relPath}.mdx`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, markdown, "utf8");
  return out;
}

/**
 * docs/vision may keep old hosted prices when marked placeholder, not current.
 * Published Astro pages must not republish those prices.
 */
function unpublishedVisionPricing(sourceRel, markdown) {
  if (sourceRel !== "docs/vision/clawql-idp-platform.md") return markdown;
  return markdown
    .replace(
      /^> Old prices in this document are a \*\*placeholder, not current\*\*\. Hosted pricing is not announced yet\.\n\n/m,
      ""
    )
    .replace(
      "Placeholder hosted maximum: **$799/month** (indicative GTM).",
      "Hosted pricing is not announced yet. Request access."
    )
    .replace(
      "Replaces $8,000–15,000+/month incumbent stacks. Hosted ClawQL pricing is not announced yet.",
      "Replaces $8,000–15,000+/month incumbent stacks. Hosted pricing is not announced yet. Request access."
    )
    .replace(
      "| **Managed Hosted**              | Shared multi-tenant (**$299/mo**) or Dedicated single-tenant (**$599/mo**). Fully managed. Tenant provisioned on signup. |",
      "| **Managed Hosted**              | Hosted pricing is not announced yet. Request access. |"
    )
    .replace(
      "| **Managed Hosted**   | Shared multi-tenant or dedicated single-tenant. Hosted pricing is not announced yet. Fully managed. Tenant provisioned on signup.                      |\n| **Enterprise**       | Dedicated node, custom SLA, on-call, HITL, vertical fine-tune adapters, security review assistance, multi-region. Hosted pricing is not announced yet. |",
      "| **Managed Hosted**   | Hosted pricing is not announced yet. Request access. |"
    )
    .replace(
      `| Developer (planned)     | Not announced | Gateway + memory (+ Onyx on Teams); no IDP/GPU                                                                                                                             |
| Shared                  | Not announced | Full IDP + Onyx + VDR + vault                                                                                                                                              |
| Dedicated               | Not announced | Single-tenant; sovereign AI bundle; SSO/RBAC                                                                                                                               |
| Enterprise              | Not announced | SLA, HITL, vertical adapters, multi-region                                                                                                                                 |
| Sovereign Security Pack | Not announced | Kata, weight integrity, Panguard fail-closed, YubiKey signing, Presidio pre-log, monthly posture (base local WORM is on by default; Object Lock on Cloud paid / regulated) |`,
      "| Hosted                  | Not announced | Hosted pricing is not announced yet. Request access. |"
    )
    .replace(
      "> Hosted plan prices are not announced yet. See also `docs/gtm/` (internal). Do not publish a hosted dollar amount from this draft.",
      "> Hosted pricing is not announced yet. Request access."
    )
    .replace(
      `### Full Stack Replacement Value

Representative: 25 users, 25k docs/mo, VDR + compliance.

| Component       | Incumbent vs ClawQL Dedicated                                               |
| --------------- | --------------------------------------------------------------------------- |
| IDP             | Hyperscience / ABBYY five–six figures → **included**                        |
| VDR             | Intralinks/Datasite/Ansarada → **included**                                 |
| Semantic search | Algolia/Coveo/Glean → **included**                                          |
| Merkle audit    | Custom build → **included**                                                 |
| Sovereign LLM   | Not available elsewhere → **included on Dedicated**                         |
| **Total**       | $8k–15k+/mo incumbents vs hosted ClawQL pricing, which is not announced yet |`,
      "### Hosted pricing\n\nHosted pricing is not announced yet. Request access."
    )
    .replace(
      "| **Enterprise (from $3,500/mo)** | Dedicated node, custom SLA, on-call, HITL, vertical fine-tune adapters, security review assistance, multi-region.        |\n",
      ""
    )
    .replace("| Planned         | $29–99/mo      |", "| Planned         | Not announced  |")
    .replace(
      `| Shared          | $299/mo        | Full IDP + Onyx + VDR + vault                                                                                                                                              |
| Dedicated       | $599/mo        | Single-tenant; sovereign AI bundle; SSO/RBAC                                                                                                                               |
| Enterprise      | from $3,500/mo | SLA, HITL, vertical adapters, multi-region                                                                                                                                 |`,
      "| Hosted          | Not announced  | Hosted pricing is not announced yet. Request access.                                                                                                                       |"
    )
    .replace(
      "| Optional add-on | +$200/mo       | Kata, weight integrity, Panguard fail-closed, YubiKey signing, Presidio pre-log, monthly posture (base local WORM is on by default; Object Lock on Cloud paid / regulated) |\n",
      ""
    )
    .replace(
      `### Full Stack Replacement Value

Representative: 25 users, 25k docs/mo, VDR + compliance.

| Component       | Incumbent vs ClawQL Dedicated                                     |
| --------------- | ----------------------------------------------------------------- |
| IDP             | Hyperscience / ABBYY five–six figures → **included**              |
| VDR             | Intralinks/Datasite/Ansarada → **included**                       |
| Semantic search | Algolia/Coveo/Glean → **included**                                |
| Merkle audit    | Custom build → **included**                                       |
| Sovereign LLM   | Not available elsewhere → **included on Dedicated**               |
| **Total**       | $8k–15k+/mo incumbents vs **≤$799/mo** placeholder hosted maximum |`,
      "### Hosted pricing\n\nHosted pricing is not announced yet. Request access."
    )
    .replace(
      "| **Total**       | $8k–15k+/mo incumbents vs **≤$799/mo** placeholder hosted maximum |",
      "| **Total**       | Hosted pricing is not announced yet. |"
    )
    .replace(
      "No document data sent to external SaaS LLM APIs on Dedicated/Enterprise sovereign paths.",
      "No document data sent to external SaaS LLM APIs on hosted sovereign paths."
    )
    .replace(
      "| Component       | Incumbent vs ClawQL Dedicated                                     |",
      "| Component       | Incumbent vs hosted ClawQL                                        |"
    )
    .replace(
      "| Sovereign LLM   | Not available elsewhere → **included on Dedicated**               |",
      "| Sovereign LLM   | Not available elsewhere → **included on hosted**                  |"
    )
    .replace(
      "Hosted Dedicated/Enterprise run a sovereign fleet inside the tenant boundary.",
      "Hosted deployments run a sovereign fleet inside the tenant boundary."
    )
    .replace(
      "> Indicative GTM numbers — validate against infrastructure cost modeling before launch. See also `docs/gtm/` (internal) for unpublished ladder variants and corrected bootstrap burn / shared-tenancy economics.",
      "> Hosted pricing is not announced yet. Request access."
    );
}

function syncSinglePage(sourceRel, destRel) {
  const src = path.join(repoRoot, sourceRel);
  if (!fs.existsSync(src)) {
    console.error(`sync-docs-sources: missing source ${sourceRel}`);
    process.exit(1);
  }
  const raw = unpublishedVisionPricing(sourceRel, fs.readFileSync(src, "utf8"));
  // prepareMdxBody appends a Next wrapper — strip it for Astro pages.
  const prepared = prepareMdxBody(raw, sourceRel).replace(
    /\nexport function wrapper\([\s\S]*$/,
    ""
  );
  const slugTitle = destRel.split("/").pop() || destRel;
  writeDoc(destRel, formatAstroDoc(prepared, slugTitle));
}

/** Promote `---` + plain-text titles to `##` (security training modules). */
function promoteHrSectionTitles(body) {
  const parts = body.split(/\n---\n/);
  if (parts.length < 2) return body;
  return parts
    .map((part, index) => {
      if (index === 0) return part;
      const lines = part.split("\n");
      let j = 0;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j >= lines.length) return part;
      const titleLine = lines[j];
      if (
        titleLine.startsWith("#") ||
        titleLine.startsWith("```") ||
        titleLine.startsWith("|") ||
        titleLine.startsWith("- ") ||
        titleLine.startsWith("* ")
      ) {
        return part;
      }
      lines[j] = `## ${titleLine.trim()}`;
      return lines.join("\n");
    })
    .join("\n\n");
}

function splitFrontmatter(source) {
  if (!source.startsWith("---")) return { fm: {}, body: source };
  const end = source.indexOf("\n---", 3);
  if (end === -1) return { fm: {}, body: source };
  const fmBlock = source.slice(3, end).trim();
  let body = source.slice(end + 4);
  if (body.startsWith("\n")) body = body.slice(1);
  /** @type {Record<string, string>} */
  const fm = {};
  let inTags = false;
  for (const line of fmBlock.split("\n")) {
    if (inTags) {
      if (/^\s*-\s+/.test(line)) continue;
      inTags = false;
    }
    if (/^tags:\s*$/.test(line)) {
      inTags = true;
      continue;
    }
    const m = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    fm[m[1]] = v;
  }
  return { fm, body };
}

function rewriteTrainingLinks(body) {
  return rewriteDocLinks(
    body
      .replaceAll("](../../charts/", `](${GH_MAIN}/charts/`)
      .replaceAll("](../../docs/", `](${GH_MAIN}/docs/`)
      .replaceAll("](../../docker/", `](${GH_MAIN}/docker/`)
      .replaceAll("](../../AGENTS.md)", `](${GH_MAIN}/AGENTS.md)`)
      .replaceAll("](../", `](${GH_MAIN}/docs/security/`),
    "docs/security/security-best-practices-series/module.md"
  );
}

function rewritePluginLinks(body) {
  return rewriteDocLinks(
    body
      .replaceAll("](../reference/clawql-plugin-registry.md)", "](/plugins#registry)")
      .replaceAll("](../design/clawql-plugin-model.md)", "](/plugins#plugin-model)")
      .replaceAll("](../mcp/mcp-tools.md)", "](/tools)")
      .replaceAll("](../getting-started/", "](/getting-started/")
      .replace(/]\(\/getting-started\/([^)#]+)\.md/g, "](/getting-started/$1")
      .replace(/\]\(([a-z0-9-]+)\.md\)/g, "](/plugins/$1)")
      .replaceAll("](../../docs/", `](${GH_MAIN}/docs/`)
      .replaceAll("](../", `](${GH_MAIN}/docs/plugins/`),
    "docs/plugins/plugin.md"
  );
}

/**
 * Remove .mdx files in a scanned directory whose slugs are not in keepSlugs.
 * Does not touch the hub page outside the directory (e.g. plugins.mdx).
 */
function pruneOrphanMdx(relDir, keepSlugs) {
  const dir = path.join(contentRoot, relDir);
  if (!fs.existsSync(dir)) return 0;
  const keep = new Set(keepSlugs);
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".mdx")) continue;
    const slug = name.replace(/\.mdx$/, "");
    if (keep.has(slug)) continue;
    fs.unlinkSync(path.join(dir, name));
    removed += 1;
    console.warn(`sync-docs-sources: removed orphan ${relDir}/${name}`);
  }
  return removed;
}

function syncSecurityTraining() {
  const seriesDir = path.join(repoRoot, "docs/security/security-best-practices-series");
  if (!fs.existsSync(seriesDir)) {
    console.error("sync-docs-sources: missing security-best-practices-series");
    process.exit(1);
  }
  const names = fs
    .readdirSync(seriesDir)
    .filter((n) => /^\d{2}-.+\.md$/.test(n) && !n.startsWith("_"))
    .sort();
  /** @type {string[]} */
  const slugs = [];
  for (const file of names) {
    const raw = fs.readFileSync(path.join(seriesDir, file), "utf8");
    const { fm, body } = splitFrontmatter(raw);
    const slugFromFile = file.replace(/^\d{2}-/, "").replace(/\.md$/, "");
    const slug = (fm.slug || slugFromFile).trim();
    const title = fm.title || slug;
    const description = fm.description || `Security training module: ${title}.`;
    const prose = rewriteTrainingLinks(promoteHrSectionTitles(body.trimStart()));
    writeDoc(
      `security/best-practices/${slug}`,
      `---\ntitle: ${yamlEscape(title)}\ndescription: ${yamlEscape(description)}\n---\n\n${prose.trim()}\n`
    );
    slugs.push(slug);
  }
  const orphans = pruneOrphanMdx("security/best-practices", slugs);
  return { count: names.length, orphans };
}

function syncPluginPages() {
  const pluginsDir = path.join(repoRoot, "docs/plugins");
  if (!fs.existsSync(pluginsDir)) {
    console.error("sync-docs-sources: missing docs/plugins");
    process.exit(1);
  }
  const names = fs
    .readdirSync(pluginsDir)
    .filter((n) => n.endsWith(".md") && n.toLowerCase() !== "readme.md")
    .sort();
  /** @type {string[]} */
  const slugs = [];
  for (const file of names) {
    const raw = fs.readFileSync(path.join(pluginsDir, file), "utf8");
    const { fm, body } = splitFrontmatter(raw);
    const slugFromFile = file.replace(/\.md$/, "");
    const slug = (fm.slug || slugFromFile).trim();
    const title = fm.title || slug;
    const description = fm.description || `${title} — Ontologiql plugin documentation`;
    const prose = rewritePluginLinks(body.trimStart());
    writeDoc(
      `plugins/${slug}`,
      `---\ntitle: ${yamlEscape(title)}\ndescription: ${yamlEscape(description)}\n---\n\n${prose.trim()}\n`
    );
    slugs.push(slug);
  }
  const orphans = pruneOrphanMdx("plugins", slugs);
  return { count: names.length, orphans };
}

let pages = 0;
for (const [source, dest] of SYNC_PAGES) {
  syncSinglePage(source, dest);
  pages += 1;
}
const training = syncSecurityTraining();
const plugins = syncPluginPages();

console.log(
  `sync-docs-sources: wrote ${pages} pages + ${training.count} security modules + ${plugins.count} plugins → src/content/docs` +
    (training.orphans || plugins.orphans
      ? ` (removed ${training.orphans + plugins.orphans} orphans)`
      : "")
);
