/**
 * known-issues.json holds problems on public pages that are waiting for a page fix.
 * It can only shrink: a new problem fails, and so does an entry that no longer happens.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { neutralName } from "./sites.mjs";

export const KNOWN_ISSUES_PATH = "scripts/docs-checks/known-issues.json";
export const SECTIONS = [
  "links",
  "externalLinks",
  "commands",
  "unprovenClaims",
  "unlistedClaims",
  "launchPages",
];

const keyOf = (item) => `${neutralName(item.subject)}\n${neutralName(item.page)}`;

export function loadKnownIssues(root) {
  return JSON.parse(readFileSync(join(root, KNOWN_ISSUES_PATH), "utf8"));
}

/**
 * An entry says that each of its items (a link, command or claim) has the same problem on
 * each of its pages. Every one of those pairs must still happen.
 */
export function compareWithKnown(found, recorded) {
  const errors = [];
  const known = new Map();
  for (const entry of recorded) {
    for (const field of ["pages", "items", "problem", "fix"]) {
      if (!entry[field]?.length) {
        errors.push(`known issue needs "${field}": ${JSON.stringify(entry)}`);
      }
    }
    for (const page of entry.pages ?? []) {
      for (const subject of entry.items ?? []) {
        const key = keyOf({ subject, page });
        if (known.has(key)) errors.push(`known issue is listed twice: ${subject} on ${page}`);
        known.set(key, { subject, page });
      }
    }
  }
  const seen = new Set();
  let stillKnown = 0;
  for (const item of found) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    if (known.has(key)) stillKnown += 1;
    else {
      const detail = item.detail ? `\n${item.detail.replace(/^/gm, "         ")}` : "";
      errors.push(`NEW  ${item.page}\n       ${item.subject}\n       ${item.problem}${detail}`);
    }
  }
  for (const [key, { subject, page }] of known) {
    if (seen.has(key)) continue;
    errors.push(
      `FIXED but still listed  ${page}\n       ${subject}\n       Remove it from ${KNOWN_ISSUES_PATH}.`
    );
  }
  return { errors, stillKnown };
}
