#!/usr/bin/env node
/**
 * Write packages/clawql-providers/digests/providers.lock.json from repo-root providers/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const digestMod = join(root, "packages/clawql-providers/src/digest.ts");

async function main() {
  // Prefer built dist when present; fall back to tsx-less dynamic import of compiled JS after build.
  let buildProvidersLock;
  try {
    ({ buildProvidersLock } = await import(
      pathToFileURL(join(root, "packages/clawql-providers/dist/index.js")).href
    ));
  } catch {
    // Dev path: compile-free reimplementation via node --experimental-strip-types if available,
    // else spawn note. Use inline duplicate of the sync algorithm for lock generation scripts.
    const { createHash } = await import("node:crypto");
    const { readdirSync, readFileSync } = await import("node:fs");
    const { relative, sep } = await import("node:path");

    const isDerived = (rel) => {
      if (rel === "linear/schema.graphql") return false;
      return (
        rel.endsWith("/introspection.json") ||
        rel === "introspection.json" ||
        rel.endsWith("/schema.graphql") ||
        rel === "schema.graphql"
      );
    };
    const toPosix = (p) => p.split(sep).join("/");
    const sha = (buf) => createHash("sha256").update(buf).digest("hex");
    const list = (providersDir) => {
      const out = [];
      const walk = (dir) => {
        for (const name of readdirSync(dir, { withFileTypes: true })) {
          if (name.name === "discovery-cache" || name.name === "node_modules") continue;
          const abs = join(dir, name.name);
          if (name.isDirectory()) walk(abs);
          else if (name.isFile()) {
            const rel = toPosix(relative(providersDir, abs));
            if (!isDerived(rel)) out.push(rel);
          }
        }
      };
      walk(providersDir);
      return out.sort();
    };
    buildProvidersLock = (providersDir) => {
      const files = {};
      let totalBytes = 0;
      for (const rel of list(providersDir)) {
        const buf = readFileSync(join(providersDir, rel));
        totalBytes += buf.byteLength;
        files[rel] = sha(buf);
      }
      const lines = Object.keys(files)
        .sort()
        .map((p) => `${p}=${files[p]}`);
      return {
        version: 1,
        generatedAt: new Date().toISOString(),
        treeSha256: sha(Buffer.from(`${lines.join("\n")}\n`, "utf8")),
        totalBytes,
        files,
      };
    };
  }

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
