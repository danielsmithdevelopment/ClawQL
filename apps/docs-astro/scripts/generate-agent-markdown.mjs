/**
 * Build agent-markdown.json for Cloudflare Pages Accept: text/markdown.
 *
 * Reads Astro content under src/content/docs (populated by import-from-next).
 * Does not depend on apps/docs/public/agent-markdown.json (gitignored / Next-only).
 *
 * Run after import-from-next: node scripts/generate-agent-markdown.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const contentRoot = path.join(appRoot, "src/content/docs");
const outFile = path.join(appRoot, "public/agent-markdown.json");

function slugToRoute(relPosix) {
  const noExt = relPosix.replace(/\.mdx$/i, "");
  if (noExt === "index") return "/";
  return `/${noExt}`;
}

function stripFrontmatter(source) {
  if (!source.startsWith("---")) return source;
  const end = source.indexOf("\n---", 3);
  if (end === -1) return source;
  let i = end + 4;
  if (source[i] === "\n") i++;
  return source.slice(i);
}

function collectMdx(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectMdx(abs, base, acc);
    } else if (ent.isFile() && ent.name.endsWith(".mdx")) {
      acc.push(abs);
    }
  }
  return acc;
}

function main() {
  if (!fs.existsSync(contentRoot)) {
    throw new Error(
      `generate-agent-markdown: missing ${contentRoot} — run import-from-next first`,
    );
  }

  const map = {};
  const files = collectMdx(contentRoot);
  for (const abs of files) {
    const rel = path.relative(contentRoot, abs).split(path.sep).join("/");
    const route = slugToRoute(rel);
    const raw = fs.readFileSync(abs, "utf8");
    const body = stripFrontmatter(raw).trim();
    if (!body) continue;
    map[route] = body.endsWith("\n") ? body : `${body}\n`;
  }

  if (!Object.keys(map).length) {
    throw new Error(
      "generate-agent-markdown: no MDX routes found under src/content/docs",
    );
  }

  // Friendly markdown 404 used by Pages Functions when the map misses a path.
  if (!map["/404"]) {
    map["/404"] =
      "# Not found\n\nThat path is not in the docs markdown map.\n\nTry [/](/), [/llms.txt](/llms.txt), [/AGENTS.md](/AGENTS.md), or [/sitemap.xml](/sitemap.xml).\n";
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(map), "utf8");
  console.log(
    `[agent-markdown] Wrote ${Object.keys(map).length} routes to public/agent-markdown.json`,
  );
}

main();
