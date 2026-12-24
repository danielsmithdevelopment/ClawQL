/**
 * Launch scan helpers for unfinished console controls.
 * Keep the approved DisabledAction list short: permission and live-state reasons only.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

export const PAGE_UNAVAILABLE_COPY = "This page is not available";

export const APPROVED_DISABLED_ACTION_REASONS: readonly string[] = [
  "Approve this connection in Review first",
  "Demo fixture entries are not a verified hash chain.",
  "Only billing admins can send invites",
  "Only billing admins can manage members",
];

const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx"]);

function isTestFile(path: string): boolean {
  return /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(path) || path.endsWith(".wire.test.ts");
}

function walk(dir: string, files: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) {
      if (name === "node_modules" || name === "dist") continue;
      walk(path, files);
      continue;
    }
    if (SOURCE_EXT.has(extname(name))) files.push(path);
  }
  return files;
}

export function scanDashboardSrcForUnfinishedControls(srcRoot: string): {
  comingSoon: string[];
  unapprovedDisabledReasons: string[];
} {
  const comingSoon: string[] = [];
  const unapprovedDisabledReasons: string[] = [];
  for (const file of walk(srcRoot)) {
    if (isTestFile(file)) continue;
    const text = readFileSync(file, "utf8");
    const rel = relative(srcRoot, file);
    if (new RegExp(["coming", "soon"].join(" "), "i").test(text)) comingSoon.push(rel);
    if (!text.includes("DisabledAction")) continue;
    const re = /<DisabledAction\b([^>]*)>/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      const attrs = match[1] ?? "";
      const quoted = attrs.match(/\breason=\{?["']([^"']+)["']\}?/);
      const ident = attrs.match(/\breason=\{([A-Z0-9_]+)\}/);
      let reason = quoted?.[1] ?? ident?.[1];
      if (!reason) continue;
      if (ident && !quoted) {
        const constMatch = text.match(
          new RegExp(`(?:const|let)\\s+${reason}\\s*=\\s*["']([^"']+)["']`),
        );
        reason = constMatch?.[1] ?? reason;
      }
      if (!APPROVED_DISABLED_ACTION_REASONS.includes(reason)) {
        unapprovedDisabledReasons.push(`${rel}: ${reason}`);
      }
    }
  }
  return { comingSoon, unapprovedDisabledReasons };
}
