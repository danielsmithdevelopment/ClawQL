/**
 * After `astro build`: alias sitemap.xml → sitemap-index.xml so Link/rel=sitemap
 * and scanners that hardcode /sitemap.xml resolve on Pages.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "../dist");
const indexPath = path.join(dist, "sitemap-index.xml");
const aliasPath = path.join(dist, "sitemap.xml");

if (!fs.existsSync(indexPath)) {
  console.error(`[postbuild-pages] missing ${indexPath}`);
  process.exit(1);
}
fs.copyFileSync(indexPath, aliasPath);
console.log("[postbuild-pages] Wrote dist/sitemap.xml (copy of sitemap-index.xml)");
