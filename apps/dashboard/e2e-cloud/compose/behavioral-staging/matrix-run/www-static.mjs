#!/usr/bin/env node
/** Serve the marketing site's static export for the WEB and DEL-13 rows. */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { repoRoot } from "./paths.mjs";

const root = join(repoRoot, "apps/www/out");
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

createServer((req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
  if (pathname === "/healthz") {
    res.writeHead(200).end("ok");
    return;
  }
  const path = normalize(join(root, decodeURIComponent(pathname)));
  if (path !== root && !path.startsWith(root + sep)) {
    res.writeHead(403).end();
    return;
  }
  const isDir = existsSync(path) && statSync(path).isDirectory();
  if (isDir && !pathname.endsWith("/")) {
    res.writeHead(301, { location: `${pathname}/` }).end();
    return;
  }
  const file = isDir ? join(path, "index.html") : path;
  if (!existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream" });
  createReadStream(file).pipe(res);
}).listen(13001, "127.0.0.1", () => console.error("[www-static] http://127.0.0.1:13001"));
