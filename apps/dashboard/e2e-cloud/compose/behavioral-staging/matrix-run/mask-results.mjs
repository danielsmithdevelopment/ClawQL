#!/usr/bin/env node
/**
 * Mask token-shaped values in matrix evidence before it is stored.
 * Covers cookies=, Bearer tokens, JWT-shaped eyJ… strings, issued API keys,
 * webhook secrets, invite tokens, and device session cookies. Text files are
 * masked in place. Files that hold only secrets or an org export are removed.
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function maskText(value) {
  return String(value)
    .replace(/cookies=[^\s"]+/gi, "cookies=[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/eyJ[A-Za-z0-9._~+/=-]+/g, "[redacted-jwt]")
    .replace(/(cqk_[a-f0-9]{16})_[A-Za-z0-9_-]+/gi, "$1_[redacted]")
    .replace(/whsec_[A-Za-z0-9+/=_-]+/g, "whsec_[redacted]")
    .replace(/([?&]token(?:_hash)?=)[^&\s"'\\]+/g, "$1[redacted]")
    .replace(/("(?:inviteToken|refresh_token|access_token|secret)\\?"\s*:\s*\\?")[^"\\]+/g, "$1[redacted]")
    .replace(/(clawql-console-device-session=)[^;\s"]+/g, "$1[redacted]");
}

export function maskValue(value) {
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map(maskValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = maskValue(item);
    return out;
  }
  return value;
}

function maskJsonFile(path) {
  const raw = readFileSync(path, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    writeFileSync(path, maskText(raw));
    return;
  }
  writeFileSync(path, `${JSON.stringify(maskValue(parsed), null, 2)}\n`);
}

const TEXT_FILE = /\.(?:txt|html|jsonl|log|md|err)$/;
const SECRET_FILE = /(?:\.secrets\.json|\.zip)$/;

export function maskTree(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) maskTree(path);
    else if (SECRET_FILE.test(name)) rmSync(path);
    else if (name.endsWith(".json")) maskJsonFile(path);
    else if (TEXT_FILE.test(name)) writeFileSync(path, maskText(readFileSync(path, "utf8")));
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: node mask-results.mjs <results.json|evidence-dir>");
    process.exit(2);
  }
  if (statSync(target).isDirectory()) maskTree(target);
  else maskJsonFile(target);
}
