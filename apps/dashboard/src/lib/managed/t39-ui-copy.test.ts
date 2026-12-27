import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

const DASHBOARD_SRC = join(import.meta.dirname, "../..");
const MANAGED_COMPONENTS_DIR = join(DASHBOARD_SRC, "components/managed");
const APP_DIR = join(DASHBOARD_SRC, "app");

function listCustomerFacingUiFiles(): string[] {
  const out: string[] = [];
  const walkComponents = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walkComponents(full);
        continue;
      }
      if (![".ts", ".tsx"].includes(extname(name))) continue;
      if (name.includes(".test.") || name.includes(".spec.")) continue;
      out.push(full);
    }
  };
  walkComponents(MANAGED_COMPONENTS_DIR);

  const walkAppPages = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        if (name === "api") continue;
        walkAppPages(full);
        continue;
      }
      if (name === "page.tsx" || name === "layout.tsx") {
        out.push(full);
      }
    }
  };
  walkAppPages(APP_DIR);

  const hostView = join(DASHBOARD_SRC, "lib/managed/agent-chat-host-view.ts");
  if (existsSync(hostView)) out.push(hostView);

  return out.sort();
}

function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ".repeat(end + 2 - i);
      i = end + 2;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const q = src[i];
      out += q;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += src[i];
    i += 1;
  }
  return out;
}

type VisibleChunk = { readonly text: string; readonly line: number };

function lineAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

function isNonCustomerLiteralContext(stripped: string, quoteStart: number, text: string): boolean {
  const before = stripped.slice(Math.max(0, quoteStart - 60), quoteStart);
  if (/\b(?:from|import|require)\s*$/.test(before)) return true;
  if (/(?:data-testid|className|id|htmlFor|name|key|type|role|aria-controls|href|src|srcSet|rel|target|method|accept|autoComplete|variant|size)\s*=\s*\{?\s*$/.test(before)) {
    return true;
  }
  if (/process\.env\[?\s*$/.test(before)) return true;
  if (/(?:===|!==|case)\s*$/.test(before)) return true;
  if (/^\/[a-z0-9/_-]*$/i.test(text.trim())) return true;
  if (/^[a-z0-9-]+(?:-[a-z0-9-]+)+$/.test(text.trim())) return true;
  return false;
}

function extractCustomerVisibleChunks(src: string): VisibleChunk[] {
  const stripped = stripComments(src);
  const chunks: VisibleChunk[] = [];

  const scanQuoted = (start: number, quote: string): number => {
    let pos = start + 1;
    while (pos < stripped.length) {
      if (stripped[pos] === "\\") {
        pos += 2;
        continue;
      }
      if (stripped[pos] === quote) {
        const text = stripped.slice(start + 1, pos).trim();
        if (text && !isNonCustomerLiteralContext(stripped, start, text)) {
          chunks.push({ text, line: lineAt(src, start) });
        }
        return pos + 1;
      }
      pos += 1;
    }
    return pos;
  };

  let i = 0;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === '"' || ch === "'") {
      i = scanQuoted(i, ch);
      continue;
    }
    if (ch === "`") {
      let pos = i + 1;
      let segStart = i + 1;
      while (pos < stripped.length) {
        if (stripped[pos] === "\\") {
          pos += 2;
          continue;
        }
        if (stripped[pos] === "`") {
          const text = stripped.slice(segStart, pos).trim();
          if (text && !isNonCustomerLiteralContext(stripped, i, text)) {
            chunks.push({ text, line: lineAt(src, segStart) });
          }
          pos += 1;
          break;
        }
        if (stripped[pos] === "$" && stripped[pos + 1] === "{") {
          const text = stripped.slice(segStart, pos).trim();
          if (text && !isNonCustomerLiteralContext(stripped, i, text)) {
            chunks.push({ text, line: lineAt(src, segStart) });
          }
          pos += 2;
          let depth = 1;
          while (pos < stripped.length && depth > 0) {
            if (stripped[pos] === '"' || stripped[pos] === "'") {
              pos = scanQuoted(pos, stripped[pos]!);
              continue;
            }
            if (stripped[pos] === "{") depth += 1;
            else if (stripped[pos] === "}") depth -= 1;
            pos += 1;
          }
          segStart = pos;
          continue;
        }
        pos += 1;
      }
      i = pos;
      continue;
    }
    i += 1;
  }

  const jsxRe = /(?<![=-])>([^<>{}=]+)</g;
  let m: RegExpExecArray | null;
  while ((m = jsxRe.exec(stripped)) !== null) {
    const raw = m[1]!;
    if (/[;{}]/.test(raw)) continue;
    const text = raw.replace(/\s+/g, " ").trim();
    if (text) chunks.push({ text, line: lineAt(src, m.index) });
  }

  return chunks;
}

const RULES: readonly {
  readonly id: string;
  readonly re: RegExp;
  readonly description: string;
}[] = [
  {
    id: "env-var-leak",
    re: /\b(?:CLAWQL_[A-Z0-9_]+|NEXT_PUBLIC_[A-Z0-9_]+|SUPABASE_[A-Z0-9_]+)\b/,
    description: "Never show environment variable names in customer-facing UI text",
  },
  {
    id: "internal-ticket-leak",
    re: /\b(?:T(?:0[1-9]|[1-4]\d)|D6b|E4|ADR\s+\d+)\b/,
    description: "Never show internal ticket or ADR identifiers in customer-facing UI text",
  },
  {
    id: "terminology-runner",
    re: /\brunners?\b/i,
    description: 'Use "computer" instead of "runner" in customer-facing UI copy',
  },
  {
    id: "terminology-node",
    re: /\bnodes?\b/i,
    description: 'Use "computer" instead of "node" in customer-facing UI copy',
  },
  {
    id: "terminology-host",
    re: /\bhosts?\b/i,
    description: 'Use "computer", "server", or "domain" instead of "host" in customer-facing UI copy',
  },
  {
    id: "internal-or-future-feature-leak",
    re: /\b(?:coming soon|not wired|stubbed|fixture-shaped|CPC usage API|IssuedApiKeyStore|NativeToolGate|sources\.json)\b/i,
    description: "Never mention internal class/file names or unavailable future features in UI copy",
  },
];

describe("T39 customer-facing UI copy & terminology scan", () => {
  it("has zero env vars, internal ticket numbers, runner/node/host leaks, or unavailable feature mentions", () => {
    const files = listCustomerFacingUiFiles();
    expect(files.length).toBeGreaterThan(20);

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(DASHBOARD_SRC, file);
      const src = readFileSync(file, "utf8");
      const chunks = extractCustomerVisibleChunks(src);
      for (const chunk of chunks) {
        for (const rule of RULES) {
          if (rule.re.test(chunk.text)) {
            violations.push(
              `${rel}:${chunk.line} [${rule.id}] ${chunk.text.slice(0, 140)} — ${rule.description}`
            );
          }
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("self-tests that the scanner catches env vars, ticket numbers, and runner/node/host copy", () => {
    const sample = [
      "export function BadSample() {",
      '  const msg = "Check CLAWQL_HOME for T39 on the remote runner host node";',
      "  return <p>Feature coming soon via CPC usage API.</p>;",
      "}",
    ].join("\n");
    const chunks = extractCustomerVisibleChunks(sample);
    const matchedIds = new Set<string>();
    for (const chunk of chunks) {
      for (const rule of RULES) {
        if (rule.re.test(chunk.text)) matchedIds.add(rule.id);
      }
    }
    expect([...matchedIds].sort()).toEqual([
      "env-var-leak",
      "internal-or-future-feature-leak",
      "internal-ticket-leak",
      "terminology-host",
      "terminology-node",
      "terminology-runner",
    ]);
  });

  it("removes the obsolete StubPage component", () => {
    expect(existsSync(join(MANAGED_COMPONENTS_DIR, "StubPage.tsx"))).toBe(false);
  });

  it("exposes accessibility landmarks and offline banner in ManagedShell", () => {
    const shell = readFileSync(join(MANAGED_COMPONENTS_DIR, "ManagedShell.tsx"), "utf8");
    expect(shell).toContain('id="main-content"');
    expect(shell).toContain("Skip to main content");
    expect(shell).toContain("OfflineBanner");
    expect(shell).toContain("useDialogA11y");
  });

  it("keeps mobile keyboard from covering composer via interactiveWidget and visualViewport", () => {
    const layout = readFileSync(join(APP_DIR, "layout.tsx"), "utf8");
    const composer = readFileSync(
      join(MANAGED_COMPONENTS_DIR, "agent-chat/AgentChatComposer.tsx"),
      "utf8"
    );
    expect(layout).toContain('interactiveWidget: "resizes-content"');
    expect(composer).toContain("visualViewport");
  });
});
