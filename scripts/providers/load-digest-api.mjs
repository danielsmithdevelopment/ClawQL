/**
 * Single entry for lock / pack / verify scripts: prefer clawql-providers dist,
 * else import TypeScript sources (Node 22+ strip-types) so walk rules are never
 * duplicated inline.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @param {string} repoRoot
 * @returns {Promise<typeof import("../../packages/clawql-providers/src/digest.ts")>}
 */
export async function loadDigestApi(repoRoot) {
  const dist = join(repoRoot, "packages/clawql-providers/dist/index.js");
  if (existsSync(dist)) {
    return import(pathToFileURL(dist).href);
  }
  const src = join(repoRoot, "packages/clawql-providers/src/digest.ts");
  if (!existsSync(src)) {
    throw new Error(
      "clawql-providers digest API missing (expected dist/ or src/digest.ts)"
    );
  }
  return import(pathToFileURL(src).href);
}
