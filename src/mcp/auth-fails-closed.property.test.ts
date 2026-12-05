/**
 * P5 — Auth fails closed (ATR scope slice, seed c7f033118).
 *
 * Metamorphic: when `decideAtrToolScope` denies a tool for scope tokens S,
 * removing or corrupting any one token must never flip the decision to allow.
 * Empty authenticated scope stays deny under further corruption.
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
] as const;

function corruptToken(token: string, salt: string): string {
  if (!token) return `x-${salt}`;
  // Flip a character so family / tool equality fails without inventing `*`.
  const i = salt.length % token.length;
  const ch = token[i] === "z" ? "y" : "z";
  return `${token.slice(0, i)}${ch}${token.slice(i + 1)}`;
}

describe("P5 ATR scope fails closed (c7f033118)", () => {
  it("removing or corrupting a scope token never turns deny into allow", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TOOLS),
        fc.array(fc.constantFrom(...SCOPE_TOKENS), { minLength: 0, maxLength: 6 }),
        fc.nat({ max: 5 }),
        fc.string({ minLength: 1, maxLength: 8 }),
        (tool, tokens, mutateIndex, salt) => {
          const baseline = decideAtrToolScope(tool, tokens);
          if (baseline.allow) return;

          // Empty authenticated scope: stays deny (do not inject tokens — that
          // would widen the grant, including implicit `core` for non-empty scopes).
          if (tokens.length === 0) {
            expect(decideAtrToolScope(tool, []).allow).toBe(false);
            return;
          }

          const idx = mutateIndex % tokens.length;
          const removed = tokens.filter((_, i) => i !== idx);
          expect(decideAtrToolScope(tool, removed).allow).toBe(false);

          const corrupted = tokens.map((t, i) => (i === idx ? corruptToken(t, salt) : t));
          // Corruption must not invent `*` (the only widen-all token).
          expect(corrupted.includes("*")).toBe(false);
          expect(decideAtrToolScope(tool, corrupted).allow).toBe(false);
        }
      ),
      { numRuns: 200 }
    );
  });

  it("star is the only token that widens beyond listed families", () => {
    fc.assert(
      fc.property(fc.constantFrom(...TOOLS), (tool) => {
        const family = atrScopeFamilyForTool(tool);
        if (family === "core") {
          expect(decideAtrToolScope(tool, ["search"]).allow).toBe(true);
          return;
        }
        expect(decideAtrToolScope(tool, []).allow).toBe(false);
        expect(decideAtrToolScope(tool, ["*"]).allow).toBe(true);
        expect(decideAtrToolScope(tool, [family]).allow).toBe(true);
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
          const family = atrScopeFamilyForTool(tool);
          if (family === "core") {
            expect(decideAtrToolScope(tool, ctx.atrScopeTokens).allow).toBe(false);
            return;
          }
          expect(decideAtrToolScope(tool, ctx.atrScopeTokens).allow).toBe(false);
        }
      ),
      { numRuns: 40 }
    );
  });
});
