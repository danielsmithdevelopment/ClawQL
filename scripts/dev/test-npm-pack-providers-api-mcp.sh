#!/usr/bin/env bash
# Smoke: pack the providers → api → mcp critical wave (see
# docs/release/npm-publish-providers-api-mcp.md), install packed tarballs for the
# api closure into an empty temp project, assert providers live under
# clawql-providers, and inspect the clawql-mcp tarball (bin + dist, no providers/).
#
# Also asserts mcp-grpc-transport is in packages[] before every published
# package that depends on it (clawql-mcp pins mcp-grpc-transport@1.0.0).
# localPackExtras is optional/own-cadence and must not be the only publish path
# for a dependency of clawql-mcp.
#
# Why not full publish-order install here: clawql-mcp's clawql-* closure is ~the
# entire npm-publish-order.json list (~28 packages). Full clean-install stays on
# scripts/dev/test-npm-pack-install.sh (CI job distribution-npm-pack-smoke).
# This job packs/installs the api-wave (~7 packages) + packs mcp for artifact
# checks — not a full graph install.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

echo "Checking mcp-grpc-transport publish order against published dependents…"
node --input-type=module <<'NODE'
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const order = JSON.parse(
  readFileSync(join(root, "scripts/release/npm-publish-order.json"), "utf8"),
);
const packages = order.packages ?? [];
const extras = order.localPackExtras ?? [];

function packageJsonPath(name) {
  if (name === "clawql-mcp") return join(root, "package.json");
  return join(root, "packages", name, "package.json");
}

function dependsOnTransport(name) {
  const path = packageJsonPath(name);
  if (!existsSync(path)) {
    throw new Error(`missing package.json for ${name}`);
  }
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  const all = {
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  };
  return Boolean(all?.["mcp-grpc-transport"]);
}

const publishedDependents = packages.filter((name) => dependsOnTransport(name));
if (publishedDependents.length === 0) {
  throw new Error(
    "expected at least one packages[] entry to depend on mcp-grpc-transport (clawql-mcp)",
  );
}

if (!packages.includes("mcp-grpc-transport")) {
  throw new Error(
    `mcp-grpc-transport must be in packages[] before published dependents: ${publishedDependents.join(", ")}`,
  );
}

if (extras.includes("mcp-grpc-transport")) {
  throw new Error(
    "mcp-grpc-transport must not stay in localPackExtras once published packages depend on it",
  );
}

const transportIdx = packages.indexOf("mcp-grpc-transport");
for (const name of publishedDependents) {
  const idx = packages.indexOf(name);
  if (idx < 0 || transportIdx >= idx) {
    throw new Error(
      `mcp-grpc-transport must appear in packages[] before ${name} (transport=${transportIdx}, ${name}=${idx})`,
    );
  }
}

const mcpPin = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  .dependencies?.["mcp-grpc-transport"];
if (mcpPin !== "1.0.0") {
  throw new Error(`clawql-mcp must pin mcp-grpc-transport@1.0.0 (got ${mcpPin})`);
}

console.log(
  `OK: mcp-grpc-transport is packages[${transportIdx}], before ${publishedDependents.join(", ")}`,
);
NODE

# mcp prepack runs `npm run build` (full monorepo). Give Node headroom on small VMs.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=8192}"

# Workspace pack roots omit clawql-mcp: its clawql-* closure ≈ full publish order.
API_WAVE_ROOTS="clawql-providers,clawql-api"

echo "Building workspace (needed for clawql-mcp pack dist + api-wave tarballs)…"
npm run build >/dev/null

INSTALL_ROOT="$(mktemp -d)"
PACK_DIR="$(mktemp -d)"
MCP_EXTRACT="$(mktemp -d)"
trap 'rm -rf "${INSTALL_ROOT}" "${PACK_DIR}" "${MCP_EXTRACT}"' EXIT

echo "Packing workspace closure for ${API_WAVE_ROOTS}…"
node scripts/release/pack-workspace-packages.mjs "${PACK_DIR}" --roots="${API_WAVE_ROOTS}"

echo "Packing clawql-mcp (prepack pins; --ignore-scripts skips a second full build)…"
node scripts/release/prepack-clawql-mcp.mjs
npm pack --pack-destination "${PACK_DIR}" --ignore-scripts >/dev/null
node scripts/release/postpack-clawql-mcp.mjs

MCP_TARBALL="$(find "${PACK_DIR}" -maxdepth 1 -regextype posix-extended \
  -regex '.*/clawql-mcp-[0-9][^/]*\.tgz' -print -quit)"
if [[ -z "${MCP_TARBALL}" || ! -f "${MCP_TARBALL}" ]]; then
  echo "ERROR: npm pack did not produce clawql-mcp-<version>.tgz" >&2
  ls -1 "${PACK_DIR}"/clawql-mcp*.tgz 2>/dev/null || true
  exit 1
fi

mapfile -t INSTALL_ORDER < <(node --input-type=module <<'NODE'
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const order = JSON.parse(
  readFileSync(join(root, "scripts/release/npm-publish-order.json"), "utf8"),
);
const ordered = [
  ...(order.localPackExtras || []),
  ...(order.packages || []),
  ...(order.localPackExtrasAfter || []),
];

function packageJsonPath(name) {
  if (name === "clawql-mcp") return join(root, "package.json");
  return join(root, "packages", name, "package.json");
}

function workspaceDeps(name) {
  const pkg = JSON.parse(readFileSync(packageJsonPath(name), "utf8"));
  const all = {
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  };
  return Object.keys(all || {}).filter(
    (dep) =>
      dep.startsWith("clawql-") ||
      dep === "mcp-grpc-transport" ||
      dep === "mcp-api-adapter",
  );
}

// Install the api-wave only (exclude clawql-mcp + packages that exist solely for mcp).
const apiNeed = new Set(["clawql-providers", "clawql-api"]);
let changed = true;
while (changed) {
  changed = false;
  for (const name of [...apiNeed]) {
    for (const dep of workspaceDeps(name)) {
      if (!apiNeed.has(dep)) {
        apiNeed.add(dep);
        changed = true;
      }
    }
  }
}

for (const name of ordered) {
  if (apiNeed.has(name) && name !== "clawql-mcp") console.log(name);
}
NODE
)

cd "${INSTALL_ROOT}"
npm init -y >/dev/null 2>&1

for name in "${INSTALL_ORDER[@]}"; do
  tarball="$(find "${PACK_DIR}" -maxdepth 1 -name "${name}-*.tgz" -print -quit)"
  if [[ -z "${tarball}" || ! -f "${tarball}" ]]; then
    echo "ERROR: missing tarball for ${name} in ${PACK_DIR}" >&2
    ls -1 "${PACK_DIR}" >&2 || true
    exit 1
  fi
  echo "Installing ${name} from $(basename "${tarball}")…"
  npm install "${tarball}" --no-fund --no-audit >/dev/null
done

# Providers must ship the staged tree; mcp must not.
node --input-type=module <<'NODE'
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const providersPkg = require("clawql-providers/package.json");
const apiPkg = require("clawql-api/package.json");
if (providersPkg.version !== "0.2.0") {
  throw new Error(`expected clawql-providers@0.2.0, got ${providersPkg.version}`);
}
if (apiPkg.version !== "0.1.0") {
  throw new Error(`expected clawql-api@0.1.0, got ${apiPkg.version}`);
}
if (apiPkg.dependencies?.["clawql-providers"] !== "0.2.0") {
  throw new Error(`clawql-api must pin clawql-providers@0.2.0`);
}

await import("clawql-providers");
await import("clawql-api");

const providersRoot = dirname(require.resolve("clawql-providers/package.json"));
const hasProviders =
  existsSync(join(providersRoot, "providers")) ||
  existsSync(join(providersRoot, "digests"));
if (!hasProviders) {
  throw new Error("clawql-providers tarball missing providers/ or digests/");
}
console.log("OK: providers + api import from packed tarballs");
NODE

# Inspect mcp tarball without installing the full clawql-* graph.
# (bin/clawql-mcp.mjs starts stdio MCP — do not execute it here.)
tar -xzf "${MCP_TARBALL}" -C "${MCP_EXTRACT}"
MCP_PKG="${MCP_EXTRACT}/package"
test -f "${MCP_PKG}/package.json"
test -f "${MCP_PKG}/bin/clawql-mcp.mjs"
test -f "${MCP_PKG}/dist/server.js"
MCP_VERSION="$(node -p "require('${MCP_PKG}/package.json').version")"
MCP_PROVIDERS_PIN="$(node -p "require('${MCP_PKG}/package.json').dependencies['clawql-providers']")"
if [[ "${MCP_VERSION}" != "8.0.0" ]]; then
  echo "ERROR: expected clawql-mcp@8.0.0 in tarball, got ${MCP_VERSION}" >&2
  exit 1
fi
if [[ "${MCP_PROVIDERS_PIN}" != "0.2.0" ]]; then
  echo "ERROR: clawql-mcp must pin clawql-providers@0.2.0 (got ${MCP_PROVIDERS_PIN})" >&2
  exit 1
fi
MCP_GRPC_PIN="$(node -p "require('${MCP_PKG}/package.json').dependencies['mcp-grpc-transport']")"
if [[ "${MCP_GRPC_PIN}" != "1.0.0" ]]; then
  echo "ERROR: clawql-mcp must pin mcp-grpc-transport@1.0.0 (got ${MCP_GRPC_PIN})" >&2
  exit 1
fi
if [[ -d "${MCP_PKG}/providers" ]]; then
  echo "ERROR: clawql-mcp tarball must not include providers/ (moved to clawql-providers)" >&2
  exit 1
fi

echo "OK: clawql-mcp tarball ${MCP_VERSION} (providers pin ${MCP_PROVIDERS_PIN}, mcp-grpc-transport pin ${MCP_GRPC_PIN}, bin+dist present, no providers/ tree)"
echo "OK: test-npm-pack-providers-api-mcp.sh"
