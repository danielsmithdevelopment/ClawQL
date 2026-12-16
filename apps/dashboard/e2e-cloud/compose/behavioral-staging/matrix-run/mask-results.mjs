#!/usr/bin/env node
/**
 * Mask token-shaped values in matrix results before they are stored.
 * Covers cookies=, Bearer tokens, and JWT-shaped eyJ… strings.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function maskText(value) {
  return String(value)
    .replace(/cookies=[^\s"]+/gi, "cookies=[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/eyJ[A-Za-z0-9._~+/=-]+/g, "[redacted-jwt]");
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
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, `${JSON.stringify(maskValue(parsed), null, 2)}\n`);
}

function walkJson(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walkJson(path);
    else if (name.endsWith(".json")) maskJsonFile(path);
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: node mask-results.mjs <results.json|evidence-dir>");
    process.exit(2);
  }
  if (statSync(target).isDirectory()) walkJson(target);
  else maskJsonFile(target);
}
