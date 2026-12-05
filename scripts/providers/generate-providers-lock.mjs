#!/usr/bin/env node
/**
 * Write packages/clawql-providers/digests/providers.lock.json from repo-root providers/.
 * Walk / derived rules come only from clawql-providers (dist or src).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDigestApi } from "./load-digest-api.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

async function main() {
  const { buildProvidersLock } = await loadDigestApi(root);
  const providersDir = join(root, "providers");
  const lock = buildProvidersLock(providersDir);
  const outPath = join(
    root,
    "packages/clawql-providers/digests/providers.lock.json",
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  console.log(
    `Wrote ${outPath} (${Object.keys(lock.files).length} files, ${lock.totalBytes} bytes, tree=${lock.treeSha256.slice(0, 12)}…)`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
