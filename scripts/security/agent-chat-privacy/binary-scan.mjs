/**
 * String/binary scan of Cloud Agent Chat sources + clawql-agents dist.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import {
  DASHBOARD_AGENT_CHAT_FILES,
  FORBIDDEN_DIST_PATTERNS,
  FORBIDDEN_SOURCE_PATTERNS,
} from "./patterns.mjs";

/**
 * @param {string} root
 * @returns {{ ok: boolean; scanned: string[]; hits: Array<{ file: string; id: string; match: string }> }}
 */
export function runBinaryScan(root) {
  /** @type {string[]} */
  const scanned = [];
  /** @type {Array<{ file: string; id: string; match: string }>} */
  const hits = [];

  const dashboardSrc = join(root, "apps/dashboard/src");
  for (const rel of DASHBOARD_AGENT_CHAT_FILES) {
    const abs = join(dashboardSrc, rel);
    if (!existsSync(abs)) {
      hits.push({
        file: relative(root, abs),
        id: "missing-source",
        match: "expected Agent Chat source is missing",
      });
      continue;
    }
    scanned.push(relative(root, abs));
    scanText(relative(root, abs), readFileSync(abs, "utf8"), hits, FORBIDDEN_SOURCE_PATTERNS);
  }

  const distDir = join(root, "packages/clawql-agents/dist");
  if (existsSync(distDir)) {
    for (const abs of listFilesRecursive(distDir)) {
      // Prefer shipped JS/CJS over maps (maps can embed unrelated strings).
      if (!/\.(js|cjs|mjs|d\.ts|d\.cts)$/.test(abs)) continue;
      const rel = relative(root, abs);
      scanned.push(rel);
      let text;
      try {
        text = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      scanText(rel, text, hits, FORBIDDEN_DIST_PATTERNS);
    }
  } else {
    hits.push({
      file: "packages/clawql-agents/dist",
      id: "missing-dist",
      match: "clawql-agents dist missing — run npm run build -w clawql-agents",
    });
  }

  return { ok: hits.length === 0, scanned, hits };
}

/**
 * @param {string} file
 * @param {string} text
 * @param {Array<{ file: string; id: string; match: string }>} hits
 * @param {typeof FORBIDDEN_SOURCE_PATTERNS} patterns
 */
function stripAttributionHeaders(text) {
  return text.replace(
    /\/\* BEGIN LICENSE ATTRIBUTION \*\/[\s\S]*?\/\* END LICENSE ATTRIBUTION \*\//g,
    ""
  );
}

function scanText(file, text, hits, patterns) {
  const attributionIds = new Set(["third-party-cockpit-t3", "third-party-cockpit-ping"]);
  const withoutAttribution = stripAttributionHeaders(text);
  for (const { id, re } of patterns) {
    const scanned = attributionIds.has(id) ? withoutAttribution : text;
    const m = scanned.match(re);
    if (m) {
      hits.push({ file, id, match: m[0] });
    }
  }
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listFilesRecursive(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) out.push(...listFilesRecursive(abs));
    else out.push(abs);
  }
  return out;
}
