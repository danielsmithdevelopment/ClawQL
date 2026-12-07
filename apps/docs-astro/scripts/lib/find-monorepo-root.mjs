/**
 * Walk up from startDir to the ClawQL monorepo root.
 *
 * Important: `apps/docs-astro` is the Astro docs *site*. A naive
 * `existsSync(…/docs)` stops at `apps/` because that directory contains
 * a folder named `docs-astro`. Require both the markdown tree (`docs/mcp`)
 * and the site (`apps/docs-astro`) so sync scripts read repo sources.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * @param {string} startDir
 * @returns {string | null}
 */
export function findMonorepoRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < 10; i++) {
    if (
      fs.existsSync(path.join(dir, "docs", "mcp")) &&
      fs.existsSync(path.join(dir, "apps", "docs-astro"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
