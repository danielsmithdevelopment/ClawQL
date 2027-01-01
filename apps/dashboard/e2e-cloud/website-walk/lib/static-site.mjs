/**
 * Serves a static export of the website with the response headers from its own
 * `_headers` file, the way Cloudflare Pages does. Serving without them would hide
 * anything the site's Content-Security-Policy blocks.
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

export function parseHeadersFile(text) {
  const rules = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      rules.push({ path: line.trim(), headers: [] });
      continue;
    }
    const at = line.indexOf(":");
    if (at > 0 && rules.length > 0) {
      rules.at(-1).headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
    }
  }
  return rules;
}

export function headersForPath(rules, path) {
  const out = {};
  for (const rule of rules) {
    const matches = rule.path.endsWith("*")
      ? path.startsWith(rule.path.slice(0, -1))
      : path === rule.path;
    if (matches) for (const [name, value] of rule.headers) out[name.toLowerCase()] = value;
  }
  return out;
}

async function resolveFile(root, path) {
  const base = join(root, normalize(path));
  if (!base.startsWith(root)) return null;
  for (const candidate of [base, join(base, "index.html")]) {
    if ((await stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  return null;
}

export async function serveSite(root, port) {
  const rules = parseHeadersFile(await readFile(join(root, "_headers"), "utf8"));
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://site").pathname);
      const file = await resolveFile(root, path);
      const body = await readFile(file ?? join(root, "404.html"));
      const type = TYPES[extname(file ?? ".html")] ?? "application/octet-stream";
      res.writeHead(file ? 200 : 404, { "content-type": type, ...headersForPath(rules, path) });
      res.end(body);
    } catch (cause) {
      res.writeHead(500).end(String(cause));
    }
  });
  await new Promise((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
  return server;
}
