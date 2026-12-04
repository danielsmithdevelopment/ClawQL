#!/usr/bin/env node
/**
 * Pack source providers/ (excluding derived GraphQL) into a digest-pinned tarball.
 *
 * Always verifies against packages/clawql-providers/digests/providers.lock.json first.
 * Pin releases on **treeSha256** (content digest). artifactSha256 is also written when
 * the host supports GNU-style deterministic tar+gzip; otherwise it may vary by OS.
 *
 *   node scripts/providers/pack-providers-artifact.mjs
 *   OUT=artifacts/clawql-providers.tgz node scripts/providers/pack-providers-artifact.mjs
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const providersDir = join(root, "providers");
const outDefault = join(root, "artifacts", "clawql-providers-sources.tgz");
const outPath = process.env.OUT?.trim() || outDefault;

function sha(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const verify = spawnSync(
  process.execPath,
  [join(root, "scripts/providers/verify-providers-lock.mjs")],
  { encoding: "utf8", cwd: root },
);
if (verify.status !== 0) {
  process.stderr.write(verify.stdout || "");
  process.stderr.write(verify.stderr || "");
  console.error(
    "pack-providers-artifact: refuse to pack — providers lock verify failed",
  );
  process.exit(verify.status ?? 1);
}

async function loadListFromPackage() {
  try {
    const mod = await import(
      pathToFileURL(join(root, "packages/clawql-providers/dist/index.js")).href
    );
    return mod.listProviderSourceFiles(providersDir);
  } catch {
    const vendored = new Set(["linear/schema.graphql"]);
    const isDerived = (rel) => {
      if (vendored.has(rel)) return false;
      return (
        rel.endsWith("/introspection.json") ||
        rel === "introspection.json" ||
        rel.endsWith("/schema.graphql") ||
        rel === "schema.graphql"
      );
    };
    const toPosix = (p) => p.split(sep).join("/");
    const out = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (name.name === "discovery-cache" || name.name === "node_modules")
          continue;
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
  }
}

const files = await loadListFromPackage();
const lock = JSON.parse(
  readFileSync(
    join(root, "packages/clawql-providers/digests/providers.lock.json"),
    "utf8",
  ),
);
const treeSha256 = lock.treeSha256;
let totalBytes = 0;
for (const rel of files) {
  totalBytes += readFileSync(join(providersDir, rel)).byteLength;
}

mkdirSync(dirname(outPath), { recursive: true });
rmSync(outPath, { force: true });

const staging = join(root, "artifacts", `.providers-pack-${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(join(staging, "providers"), { recursive: true });

for (const rel of files) {
  const dest = join(staging, "providers", rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(join(providersDir, rel)));
}

let deterministic = false;
const tarList = spawnSync(
  "tar",
  [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-cf",
    "-",
    "-C",
    staging,
    "providers",
  ],
  { encoding: "buffer", maxBuffer: 512 * 1024 * 1024 },
);

if (tarList.status === 0 && tarList.stdout) {
  const gzip = spawnSync("gzip", ["-n"], {
    input: tarList.stdout,
    encoding: "buffer",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (gzip.status === 0 && gzip.stdout) {
    writeFileSync(outPath, gzip.stdout);
    deterministic = true;
  }
}

if (!deterministic) {
  const tar = spawnSync("tar", ["-czf", outPath, "-C", staging, "providers"], {
    encoding: "utf8",
  });
  if (tar.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    console.error(tar.stderr || tar.stdout || "tar failed");
    process.exit(tar.status ?? 1);
  }
}

rmSync(staging, { recursive: true, force: true });

const tgzSha = sha(readFileSync(outPath));
const metaPath = `${outPath}.sha256.json`;
writeFileSync(
  metaPath,
  `${JSON.stringify(
    {
      artifact: relative(root, outPath).split(sep).join("/"),
      treeSha256,
      pin: "treeSha256",
      artifactSha256: tgzSha,
      artifactSha256Deterministic: deterministic,
      fileCount: files.length,
      totalBytes,
      generatedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`,
);

console.log(`packed ${outPath}`);
console.log(`treeSha256=${treeSha256} (pin)`);
console.log(
  `artifactSha256=${tgzSha}${deterministic ? " (deterministic)" : " (host-dependent; pin treeSha256)"}`,
);
console.log(`files=${files.length} bytes=${totalBytes}`);
console.log(`meta=${metaPath}`);
