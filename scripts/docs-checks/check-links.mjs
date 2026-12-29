#!/usr/bin/env node
/**
 * Link checker for the built website and docs site.
 *
 *   node scripts/docs-checks/check-links.mjs             internal links and anchors, no network
 *   node scripts/docs-checks/check-links.mjs --external  links to other sites
 *
 * Internal means: a path on either site, an anchor, or a file in this repository on GitHub.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { anchorsOf, decodeEntities, metaRefreshTarget, tags } from "./html.mjs";
import { compareWithKnown, loadKnownIssues } from "./known-issues.mjs";
import { loadSites, resolvePath, rootFrom, routeOf, walk } from "./sites.mjs";

const REPO_FILE =
  /^https:\/\/(?:github\.com\/danielsmithdevelopment\/ClawQL\/(?:blob|tree|raw)|raw\.githubusercontent\.com\/danielsmithdevelopment\/ClawQL)\/main(?:\/([^#?]*))?/i;

const URL_ATTRS = {
  a: ["href"],
  area: ["href"],
  link: ["href"],
  img: ["src"],
  script: ["src"],
  iframe: ["src"],
  source: ["src"],
  video: ["src", "poster"],
  audio: ["src"],
  form: ["action"],
};

/** These name an origin to connect to early. They are not pages. */
const ORIGIN_ONLY_RELS = /\b(?:preconnect|dns-prefetch)\b/i;

export function linksInHtml(html) {
  const links = [];
  for (const { name, attrs } of tags(html)) {
    if (name === "link" && ORIGIN_ONLY_RELS.test(attrs.rel ?? "")) continue;
    for (const attr of URL_ATTRS[name] ?? []) {
      if (attrs[attr] !== undefined) links.push(attrs[attr].trim());
    }
    if (attrs.srcset) {
      links.push(...attrs.srcset.split(",").map((part) => part.trim().split(/\s+/)[0]));
    }
  }
  const refresh = metaRefreshTarget(html);
  if (refresh) links.push(refresh);
  return links.filter((link) => link !== "");
}

export function linksInText(file, text) {
  if (file.endsWith(".xml")) {
    return [...text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => decodeEntities(m[1].trim()));
  }
  return [...text.matchAll(/\]\((?!<)([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]);
}

/** The site root also serves Markdown and text versions for agents, and the sitemap. */
function isTextWithLinks(rel) {
  return /^\/?(?:sitemap[^/]*\.xml|llms[^/]*\.txt|[^/]+\.md)$/.test(rel);
}

export function collectLinks(sites) {
  const out = [];
  for (const site of sites) {
    for (const file of walk(site.dist)) {
      const route = routeOf(site.dist, file);
      const isHtml = extname(file) === ".html";
      if (!isHtml && !isTextWithLinks(route)) continue;
      const body = readFileSync(file, "utf8");
      const links = isHtml ? linksInHtml(body) : linksInText(file, body);
      for (const link of new Set(links)) {
        out.push({ site, page: `${site.id}:${route}`, route, link });
      }
    }
  }
  return out;
}

function createAnchorReader() {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) {
      const html = readFileSync(file, "utf8");
      cache.set(file, { anchors: anchorsOf(html), refresh: metaRefreshTarget(html) });
    }
    return cache.get(file);
  };
}

/** Returns null when the link works, a string when it does not, or { external } to test later. */
export function checkLink({ site, route, link }, sites, repoPaths, readPage) {
  if (/^(?:mailto|tel|sms|data|javascript|blob):/i.test(link)) return null;
  let url;
  try {
    url = new URL(link, `https://${site.hosts[0]}${route}`);
  } catch {
    return "not a valid URL";
  }
  const repo = REPO_FILE.exec(url.href);
  if (repo) {
    const path = decodeURIComponent(repo[1] ?? "").replace(/\/+$/, "");
    return path === "" || repoPaths.has(path) ? null : `${path} is not in the repository`;
  }

  for (let hop = 0; hop < 6; hop += 1) {
    const target = sites.find((s) => s.hosts.includes(url.hostname));
    if (!target) return hop === 0 && /^https?:$/.test(url.protocol) ? { external: url.href } : null;
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return "the path is not valid";
    }
    const hit = resolvePath(target, pathname);
    if (!hit) return `${target.id} has no page or file at ${pathname}`;
    if (hit.dynamic) return null;
    const next = hit.redirect ?? (hit.file.endsWith(".html") ? readPage(hit.file).refresh : null);
    if (next) {
      const hash = url.hash;
      url = new URL(next, url);
      if (!url.hash) url.hash = hash;
      continue;
    }
    const anchor = url.hash.slice(1);
    if (!anchor || anchor === "top" || anchor.startsWith(":~:") || !hit.file.endsWith(".html")) {
      return null;
    }
    let name = anchor;
    try {
      name = decodeURIComponent(anchor);
    } catch {
      /* use the raw text */
    }
    const { anchors } = readPage(hit.file);
    return anchors.has(name) || anchors.has(anchor)
      ? null
      : `${target.id}:${pathname} has no section #${name}`;
  }
  return "redirects in a loop";
}

export function repoPathsOf(root) {
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  }).split("\0");
  const paths = new Set(files);
  for (const file of files) {
    for (let dir = dirname(file); dir !== "." && !paths.has(dir); dir = dirname(dir))
      paths.add(dir);
  }
  return paths;
}

/**
 * A broken link in the header, menu or footer appears on nearly every page. Report it once,
 * so that adding a page does not look like a new problem.
 */
export function groupShared(problems, pageCounts) {
  const pagesOf = Map.groupBy(problems, (p) => `${p.page.split(":")[0]}\n${p.subject}`);
  const out = [];
  for (const group of pagesOf.values()) {
    const site = group[0].page.split(":")[0];
    const isShared = group.length > 10 && group.length > pageCounts[site] / 2;
    if (isShared) out.push({ ...group[0], page: `${site}:(header, menu or footer)` });
    else out.push(...group);
  }
  return out;
}

export function checkInternal(sites, repoPaths) {
  const readPage = createAnchorReader();
  const links = collectLinks(sites);
  const problems = [];
  const external = new Map();
  for (const item of links) {
    const result = checkLink(item, sites, repoPaths, readPage);
    if (result === null) continue;
    if (typeof result === "string") {
      problems.push({ page: item.page, subject: item.link, problem: result });
      continue;
    }
    const bare = result.external.replace(/#.*$/, "");
    external.set(bare, (external.get(bare) ?? new Set()).add(item.page));
  }
  const pageCounts = {};
  for (const site of sites) {
    const pages = new Set(links.filter((l) => l.site === site).map((l) => l.page));
    pageCounts[site.id] = pages.size;
  }
  return { count: links.length, problems: groupShared(problems, pageCounts), external };
}

/** Example hosts and hosts that exist only on the reader's machine or cluster. */
const NOT_PUBLIC =
  /^(?:localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|\[)|(?:^|\.)(?:example(?:\.com|\.org|\.net)?|localhost|local|internal|svc|invalid|test)$/i;

/**
 * Only a clear answer counts as broken. Many sites refuse robots, so 401, 403, 429 and 5xx
 * are reported as "not confirmed", never as working.
 */
export async function probe(
  url,
  fetchImpl = fetch,
  wait = (ms) => new Promise((r) => setTimeout(r, ms))
) {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await wait(2000 * attempt);
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
        headers: { "user-agent": "Mozilla/5.0 (compatible; docs-link-check)", accept: "*/*" },
      });
      await response.body?.cancel();
      if (response.ok) return { state: "ok" };
      if (response.status === 404 || response.status === 410) {
        return { state: "broken", detail: `answers ${response.status}` };
      }
      last = `answers ${response.status}`;
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      const code = error?.cause?.code ?? error?.name ?? "error";
      last = code === "ENOTFOUND" ? "the host name does not exist" : `no answer (${code})`;
    }
  }
  return {
    state: last === "the host name does not exist" ? "broken" : "unconfirmed",
    detail: last,
  };
}

async function checkExternal(external) {
  const queue = [...external.keys()].filter((url) => !NOT_PUBLIC.test(new URL(url).hostname));
  const total = queue.length;
  const problems = [];
  const unconfirmed = [];
  const worker = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      const { state, detail } = await probe(url);
      if (state === "unconfirmed") unconfirmed.push({ url, detail });
      if (state !== "broken") continue;
      for (const page of external.get(url)) problems.push({ page, subject: url, problem: detail });
    }
  };
  await Promise.all(Array.from({ length: 12 }, worker));
  return { total, problems, unconfirmed };
}

async function main() {
  const root = rootFrom(process.argv);
  const sites = loadSites(root);
  const known = loadKnownIssues(root);
  const internal = checkInternal(sites, repoPathsOf(root));

  let label = "internal links";
  let { count, problems } = internal;
  let recorded = known.links;
  if (process.argv.includes("--external")) {
    const result = await checkExternal(internal.external);
    label = "external links";
    count = result.total;
    problems = result.problems;
    recorded = known.externalLinks;
    // An address that gives no clear answer today has not been fixed.
    for (const { url } of result.unconfirmed) {
      for (const page of internal.external.get(url)) {
        const isRecorded = recorded.some((e) => e.items.includes(url) && e.pages.includes(page));
        if (isRecorded) problems.push({ page, subject: url, problem: "no clear answer" });
      }
    }
    if (result.unconfirmed.length) {
      console.log(`Not confirmed, and not counted as working (${result.unconfirmed.length}):`);
      for (const { url, detail } of result.unconfirmed) console.log(`  ${url} — ${detail}`);
    }
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify(problems, null, 2));

  const { errors, stillKnown } = compareWithKnown(problems, recorded);
  if (errors.length) {
    console.error(`${label}: ${errors.length} problem(s)\n`);
    for (const error of errors) console.error(`  ${error}\n`);
    process.exit(1);
  }
  console.log(`${label}: ${count} checked, no new problems, ${stillKnown} known.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
