#!/usr/bin/env node
/**
 * Pack source providers/ (excluding derived GraphQL) into artifacts/providers-*.tgz
 * and print the tree SHA-256 for digest-pinning releases.
 *
 *   node scripts/providers/pack-providers-artifact.mjs
 *   OUT=artifacts/clawql-providers.tgz node scripts/providers/pack-providers-artifact.mjs
 */
import { createHash } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const providersDir = join(root, "providers");
const outDefault = join(root, "artifacts", "clawql-providers-sources.tgz");
const outPath = process.env.OUT?.trim() || outDefault;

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

function list(providers) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.name === "discovery-cache" || name.name === "node_modules") continue;
      const abs = join(dir, name.name);
      if (name.isDirectory()) walk(abs);
      else if (name.isFile()) {
        const rel = toPosix(relative(providers, abs));
        if (!isDerived(rel)) out.push(rel);
      }
    }
  };
  walk(providers);
  return out.sort();
}

const files = list(providersDir);
const lockLines = [];
let totalBytes = 0;
for (const rel of files) {
  const buf = readFileSync(join(providersDir, rel));
  totalBytes += buf.byteLength;
  lockLines.push(`${rel}=${sha(buf)}`);
}
const treeSha256 = sha(Buffer.from(`${lockLines.join("\n")}\n`, "utf8"));

mkdirSync(dirname(outPath), { recursive: true });
rmSync(outPath, { force: true });

// Prefer system tar; exclude derived GraphQL via --exclude patterns.
const excludes = [
  "--exclude=**/introspection.json",
  "--exclude=**/schema.graphql",
  "--exclude=discovery-cache",
];
// Keep Linear SDL: GNU tar exclude can't easily negate; copy staging instead.
const staging = join(root, "artifacts", `.providers-pack-${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(join(staging, "providers"), { recursive: true });

for (const rel of files) {
  const dest = join(staging, "providers", rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(join(providersDir, rel)));
}

const tar = spawnSync(
  "tar",
  ["-czf", outPath, "-C", staging, "providers"],
  { encoding: "utf8" },
);
rmSync(staging, { recursive: true, force: true });
if (tar.status !== 0) {
  console.error(tar.stderr || tar.stdout || "tar failed");
  process.exit(tar.status ?? 1);
}

const tgzSha = sha(readFileSync(outPath));
const metaPath = `${outPath}.sha256.json`;
writeFileSync(
  metaPath,
  `${JSON.stringify(
    {
      artifact: relative(root, outPath).split(sep).join("/"),
      artifactSha256: tgzSha,
      treeSha256,
      fileCount: files.length,
      totalBytes,
      generatedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`,
);

console.log(`packed ${outPath}`);
console.log(`artifactSha256=${tgzSha}`);
console.log(`treeSha256=${treeSha256}`);
console.log(`files=${files.length} bytes=${totalBytes}`);
console.log(`meta=${metaPath}`);
// silence unused
void excludes;
