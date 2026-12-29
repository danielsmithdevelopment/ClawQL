/**
 * The two built sites, and the rules for turning a URL into a file the host would serve.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** Both names are listed so the checks give the same answer before and after the rename. */
export const SITES = [
  {
    id: "website",
    dist: "apps/www/out",
    functions: "apps/www/functions",
    hosts: ["clawql.com", "www.clawql.com", "ontologiql.com", "www.ontologiql.com"],
  },
  {
    id: "docs",
    dist: "apps/docs-astro/dist",
    functions: "apps/docs-astro/functions",
    hosts: ["docs.clawql.com", "docs.ontologiql.com"],
  },
];

/** The repository, or the folder given with `--root` so that a test can check a bad example. */
export function rootFrom(args) {
  const at = args.indexOf("--root");
  return at === -1 ? join(dirname(fileURLToPath(import.meta.url)), "../..") : args[at + 1];
}

export function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out.sort();
}

/** `out/pricing/index.html` → `/pricing/`; `out/404.html` → `/404`. */
export function routeOf(dist, file) {
  const rel = relative(dist, file).replace(/\\/g, "/");
  if (rel === "index.html") return "/";
  if (rel.endsWith("/index.html")) return `/${rel.slice(0, -"index.html".length)}`;
  return `/${rel.replace(/\.html$/, "")}`;
}

/** Path rules only. A rule for a whole other host cannot make a path on this site work. */
export function readRedirects(dist) {
  const file = join(dist, "_redirects");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("/"))
    .map((line) => {
      const [from, to] = line.split(/\s+/);
      return { from, to };
    });
}

/** Pages Functions add routes that have no file, such as `/mcp`. */
export function readFunctionRoutes(dir) {
  if (!existsSync(dir)) return new Set();
  const routes = new Set();
  for (const file of walk(dir)) {
    const rel = relative(dir, file).replace(/\\/g, "/");
    if (!/\.(ts|js)$/.test(rel) || /(^|\/)_|\[|\.test\./.test(rel)) continue;
    if (!/export\s+(?:async\s+)?(?:function|const)\s+onRequest/.test(readFileSync(file, "utf8"))) {
      continue;
    }
    routes.add(`/${rel.replace(/\.(ts|js)$/, "").replace(/\/index$/, "")}`);
  }
  return routes;
}

export function loadSites(root) {
  return SITES.map((site) => {
    const dist = join(root, site.dist);
    if (!existsSync(join(dist, "index.html"))) {
      throw new Error(`${site.dist}/index.html is missing. Build the ${site.id} first.`);
    }
    return {
      ...site,
      dist,
      redirects: readRedirects(dist),
      functionRoutes: readFunctionRoutes(join(root, site.functions)),
    };
  });
}

export function resolvePath(site, pathname) {
  const trimmed = pathname.replace(/\/+$/, "") || "/";
  const file = join(site.dist, pathname);
  if (existsSync(file) && statSync(file).isFile()) return { file };
  for (const candidate of [join(file, "index.html"), join(site.dist, `${trimmed}.html`)]) {
    if (existsSync(candidate)) return { file: candidate };
  }
  for (const { from, to } of site.redirects) {
    if (from === pathname || from === trimmed) return { redirect: to };
    if (from.endsWith("/*") && pathname.startsWith(from.slice(0, -1))) {
      return { redirect: to.replace(":splat", pathname.slice(from.length - 1)) };
    }
  }
  if (site.functionRoutes.has(trimmed)) return { dynamic: true };
  return null;
}

/** One name for each page, link and command, whichever product name the page uses. */
export function neutralName(text) {
  return text
    .replace(/ontologiql\.com/gi, "clawql.com")
    .replace(/\bontologiql(?=[\s\-:/]|$)/g, "clawql")
    .replace(/\bOntologiql\b/g, "ClawQL")
    .replace(/\bclawql-mcp@[\w.-]+/g, "clawql-mcp");
}
