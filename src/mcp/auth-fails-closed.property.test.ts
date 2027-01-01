/**
 * P5 — Auth fails closed (ATR scope slice, seed c7f033118).
 *
 * Properties: scope monotonicity; starting from an allow, stripping every
 * granting family token and `*` yields deny. Empty authenticated scope denies
 * all tools (including implicit-core tools). Any non-empty scope still grants
 * the implicit `core` family.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { grpcAuthContextFromAuthorizeResult } from "../../packages/mcp-grpc-transport/src/server.js";
import { atrScopeFamilyForTool, decideAtrToolScope } from "./atr-tool-scope.js";

const TOOLS = [
  "execute",
  "search",
  "memory_recall",
  "data_query",
  "inspect_pdf",
  "web_fetch",
  "sandbox_exec",
  "read_around",
  "cache",
  "resume",
  "clawql_settings_update",
  "clawql_settings_read",
  "clawql_mentions_search",
  "clawql_evidence",
  "clawql_open_file",
  "clawql_console",
] as const;

const SCOPE_TOKENS = [
  "execute",
  "search",
  "memory",
  "data",
  "documents",
  "web",
  "core",
  "sandbox_exec",
  "read_around",
  "*",
] as const;

function uniqueSorted(tokens: readonly string[]): string[] {
  return [...new Set(tokens)].sort();
}

function isSubset(s: readonly string[], t: readonly string[]): boolean {
  const setT = new Set(t);
  return s.every((x) => setT.has(x));
}

describe("P5 ATR scope fails closed (c7f033118)", () => {
  it("scope monotonicity: allow(S)⇒allow(T) when S⊆T; deny(T)⇒deny(S)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TOOLS),
        fc.array(fc.constantFrom(...SCOPE_TOKENS), { minLength: 0, maxLength: 6 }),
        fc.array(fc.constantFrom(...SCOPE_TOKENS), { minLength: 0, maxLength: 6 }),
        (tool, a, b) => {
          const s = uniqueSorted(a);
          const t = uniqueSorted([...a, ...b]);
          expect(isSubset(s, t)).toBe(true);

          const allowS = decideAtrToolScope(tool, s).allow;
          const allowT = decideAtrToolScope(tool, t).allow;
          if (allowS) expect(allowT).toBe(true);
          if (!allowT) expect(allowS).toBe(false);
        }
      ),
      { numRuns: 200 }
    );
  });

  it("allow → strip granting family and * → deny (implicit core preserved in model)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TOOLS),
        fc.array(fc.constantFrom(...SCOPE_TOKENS), { minLength: 1, maxLength: 6 }),
        (tool, rawTokens) => {
          const tokens = uniqueSorted(rawTokens);
          const baseline = decideAtrToolScope(tool, tokens);
          if (!baseline.allow) return;

          const family = atrScopeFamilyForTool(tool);
          // Drop every token that could grant this tool: family, exact tool name, `*`.
          // Keep unrelated non-empty tokens so implicit `core` still applies when
          // the tool is core — those cases are filtered below.
          const stripped = tokens.filter((t) => t !== "*" && t !== family && t !== tool);

          if (family === "core") {
            // Any remaining non-empty scope still grants core — strip to empty.
            expect(decideAtrToolScope(tool, []).allow).toBe(false);
            return;
          }

          expect(decideAtrToolScope(tool, stripped).allow).toBe(false);
          // Empty authenticated scope also denies.
          expect(decideAtrToolScope(tool, []).allow).toBe(false);
        }
      ),
      { numRuns: 200 }
    );
  });

  it("star allows all; empty authenticated scope denies all", () => {
    fc.assert(
      fc.property(fc.constantFrom(...TOOLS), (tool) => {
        expect(decideAtrToolScope(tool, []).allow).toBe(false);
        expect(decideAtrToolScope(tool, ["*"]).allow).toBe(true);
        const family = atrScopeFamilyForTool(tool);
        if (family === "core") {
          // Implicit core: any non-empty non-star scope grants core tools.
          expect(decideAtrToolScope(tool, ["search"]).allow).toBe(true);
        } else {
          expect(decideAtrToolScope(tool, [family]).allow).toBe(true);
        }
      }),
      { numRuns: 50 }
    );
  });

  it("c7f033118: gRPC authenticated empty/missing scope maps to ATR deny", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TOOLS),
        fc.oneof(
          fc.constant({ ok: true as const, sub: "u", scope: [] as string[] }),
          fc.constant({ ok: true as const, sub: "u" }),
          fc.constant({ ok: true as const, tenantId: "t1" })
        ),
        (tool, auth) => {
          const ctx = grpcAuthContextFromAuthorizeResult(auth);
          expect(ctx.atrScopeTokens).toEqual([]);
          // Empty authenticated scope denies every tool, including core.
          expect(decideAtrToolScope(tool, ctx.atrScopeTokens).allow).toBe(false);
        }
      ),
      { numRuns: 40 }
    );
  });
});
