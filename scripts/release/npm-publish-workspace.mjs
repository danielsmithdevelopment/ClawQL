#!/usr/bin/env node
/**
 * Publish clawql-* workspace packages in topological order, then clawql-mcp.
 *
 * Every package in npm-publish-order.json is required: clawql-mcp installs from the registry, so
 * one missing package breaks it for everyone. The script checks the whole list before it publishes
 * anything, and stops at the first failure. Run it again from the same commit to continue; packages
 * that this commit already published are skipped.
 *
 * Requires NPM_TOKEN (NODE_AUTH_TOKEN) and/or npm OIDC trusted publishing. npm OIDC works only for
 * packages that already exist on npm, so a first-time package needs the token.
 *
 * Dry run (reads the registry, publishes nothing):
 *   node scripts/release/npm-publish-workspace.mjs --dry-run
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const dryRun = process.argv.includes("--dry-run");
const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const names = readJson("scripts/release/npm-publish-order.json").packages;
const versionOf = (name) =>
  readJson(name === "clawql-mcp" ? "package.json" : `packages/${name}/package.json`).version;

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function stop(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

/** The published manifest, or undefined when npm does not have this version. */
function published(name, version) {
  try {
    const out = run("npm", ["view", `${name}@${version}`, "gitHead", "dist.integrity", "--json"]);
    return out.trim() ? JSON.parse(out) : undefined;
  } catch (error) {
    if (`${error.stdout}${error.stderr}`.includes("E404")) return undefined;
    return stop(`could not check ${name}@${version} on npm.\n${error.stderr}`);
  }
}

function packedIntegrity(name) {
  const out = JSON.parse(run("npm", ["pack", "-w", name, "--dry-run", "--json", "--ignore-scripts"]));
  return Object.values(out)[0].integrity;
}

const head = run("git", ["rev-parse", "HEAD"]).trim();
const toPublish = [];
const conflicts = [];
for (const name of names) {
  const version = versionOf(name);
  const existing = published(name, version);
  if (!existing) {
    toPublish.push({ name, version });
  } else if (
    name !== "clawql-mcp" &&
    (existing.gitHead === head || existing["dist.integrity"] === packedIntegrity(name))
  ) {
    console.log(`Already on npm: ${name}@${version}`);
  } else {
    conflicts.push(`${name}@${version}`);
  }
}
if (conflicts.length > 0) {
  stop(
    `npm already has these versions with different contents: ${conflicts.join(", ")}.\n` +
      "npm never replaces a version. Give each one a new version and update the packages that pin it. " +
      "Nothing was published."
  );
}

console.log(`To publish: ${toPublish.map((p) => `${p.name}@${p.version}`).join(", ")}`);
if (dryRun) {
  console.log("Dry run complete. Nothing was published.");
  process.exit(0);
}

const packDir = mkdtempSync(join(tmpdir(), "npm-publish-"));
process.on("exit", () => rmSync(packDir, { recursive: true, force: true }));

function publish(name) {
  let target = ["-w", name];
  if (name === "clawql-mcp") {
    run("npm", ["pack", "--pack-destination", packDir]);
    target = [join(packDir, readdirSync(packDir).find((file) => file.endsWith(".tgz")))];
  }
  run("npm", ["publish", ...target, "--provenance", "--access", "public"]);
}

const done = [];
for (const { name, version } of toPublish) {
  console.log(`Publishing ${name}@${version}…`);
  try {
    publish(name);
  } catch (error) {
    stop(
      `${name}@${version} was not published.\n${error.stdout ?? ""}${error.stderr ?? error.message}\n` +
        `Published in this run: ${done.join(", ") || "nothing"}.\n` +
        "clawql-mcp was not published, so npm users still get the previous release. " +
        "Fix the cause and run this again from the same commit."
    );
  }
  done.push(`${name}@${version}`);
}
console.log("Publish complete.");
