/**
 * P5 — Auth fails closed (credential + audience slices).
 *
 * Properties start from an **allow**, then apply near-miss mutations that must
 * never stay allowed. Seeds touch dashboard AA series + ATR; this file covers
 * gateway / MCP resource decision cores.
 */
import { Effect } from "effect";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveAtrClaimsFromHeaders, type GatewayAuthConfig } from "./gateway.js";
import { idJagAudienceMatches } from "./inbound/id-jag.js";
import { resolveTokenAudienceEffect, resourcesMatch } from "./inbound/protected-resource.js";

const CORRECT_KEY = "clawql-static-key-correct";
const apiKeyConfig: GatewayAuthConfig = {
  mode: "apiKey",
  apiKey: CORRECT_KEY,
};

type NearMiss =
  | { readonly kind: "byte_flip"; readonly at: number }
  | { readonly kind: "prefix" }
  | { readonly kind: "suffix" }
  | { readonly kind: "case_flip"; readonly at: number }
  | { readonly kind: "internal_ws"; readonly at: number }
  | { readonly kind: "lowercase_bearer" }
  | { readonly kind: "wrong_header"; readonly header: "x-api-key" | "x-clawql-api-key" }
  | { readonly kind: "auth_ok_x_api_key_wrong" }
  | { readonly kind: "empty_x_api_key_with_auth" }
  | { readonly kind: "raw_auth_no_bearer" };

function applyNearMiss(miss: NearMiss): Record<string, string | undefined> {
  const key = CORRECT_KEY;
  switch (miss.kind) {
    case "byte_flip": {
      const i = miss.at % key.length;
      const ch = key[i] === "a" ? "b" : "a";
      const bad = `${key.slice(0, i)}${ch}${key.slice(i + 1)}`;
      return { authorization: `Bearer ${bad}` };
    }
    case "prefix":
      return { authorization: `Bearer x${key}` };
    case "suffix":
      return { authorization: `Bearer ${key}x` };
    case "case_flip": {
      const i = miss.at % key.length;
      const c = key[i]!;
      const flipped = c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase();
      // If flip is a no-op (digit), force a different char.
      const ch = flipped === c ? (c === "0" ? "1" : "0") : flipped;
      const bad = `${key.slice(0, i)}${ch}${key.slice(i + 1)}`;
      return { authorization: `Bearer ${bad}` };
    }
    case "internal_ws": {
      const i = Math.max(1, miss.at % key.length);
      const bad = `${key.slice(0, i)} ${key.slice(i)}`;
      return { authorization: `Bearer ${bad}` };
    }
    case "lowercase_bearer":
      // Intended: Authorization is matched case-insensitively for the Bearer prefix.
      return { authorization: `bearer ${key}` };
    case "wrong_header":
      return { [miss.header]: `${key}-wrong` };
    case "auth_ok_x_api_key_wrong":
      // x-api-key wins over Authorization — wrong x-api-key must deny even with
      // a correct Bearer.
      return { authorization: `Bearer ${key}`, "x-api-key": `${key}-wrong` };
    case "empty_x_api_key_with_auth":
      // Empty x-api-key is still "presented" and preferred over Authorization.
      return { authorization: `Bearer ${key}`, "x-api-key": "" };
    case "raw_auth_no_bearer":
      // Intended: Authorization without `Bearer ` is treated as the raw key.
      return { authorization: key };
  }
}

describe("P5 gateway credential fails closed", () => {
  it("correct key allows; near-miss presentations deny", async () => {
    // Pin intended lenient forms first.
    expect(
      (await resolveAtrClaimsFromHeaders({ authorization: `Bearer ${CORRECT_KEY}` }, apiKeyConfig))
        .ok
    ).toBe(true);
    expect(
      (await resolveAtrClaimsFromHeaders({ authorization: `bearer ${CORRECT_KEY}` }, apiKeyConfig))
        .ok
    ).toBe(true);
    expect(
      (await resolveAtrClaimsFromHeaders({ authorization: CORRECT_KEY }, apiKeyConfig)).ok
    ).toBe(true);
    expect((await resolveAtrClaimsFromHeaders({ "x-api-key": CORRECT_KEY }, apiKeyConfig)).ok).toBe(
      true
    );

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.record({
            kind: fc.constant("byte_flip" as const),
            at: fc.nat({ max: CORRECT_KEY.length - 1 }),
          }),
          fc.constant({ kind: "prefix" as const }),
          fc.constant({ kind: "suffix" as const }),
          fc.record({
            kind: fc.constant("case_flip" as const),
            at: fc.nat({ max: CORRECT_KEY.length - 1 }),
          }),
          fc.record({
            kind: fc.constant("internal_ws" as const),
            at: fc.integer({ min: 1, max: CORRECT_KEY.length - 1 }),
          }),
          fc.constant({ kind: "wrong_header" as const, header: "x-api-key" as const }),
          fc.constant({ kind: "wrong_header" as const, header: "x-clawql-api-key" as const }),
          fc.constant({ kind: "auth_ok_x_api_key_wrong" as const }),
          fc.constant({ kind: "empty_x_api_key_with_auth" as const })
        ),
        async (miss) => {
          const headers = applyNearMiss(miss);
          const decision = await resolveAtrClaimsFromHeaders(headers, apiKeyConfig);
          expect(decision.ok).toBe(false);
        }
      ),
      { numRuns: 120 }
    );
  });

  it("documents intended lenient Authorization forms (lowercase Bearer / raw key)", async () => {
    // Allow-paths by design: header values are trimmed, Bearer is matched
    // case-insensitively, and Authorization without `Bearer ` is the raw key.
    expect(
      (await resolveAtrClaimsFromHeaders({ authorization: `bearer ${CORRECT_KEY}` }, apiKeyConfig))
        .ok
    ).toBe(true);
    expect(
      (await resolveAtrClaimsFromHeaders({ authorization: CORRECT_KEY }, apiKeyConfig)).ok
    ).toBe(true);
    expect(
      (
        await resolveAtrClaimsFromHeaders(
          { authorization: ` Bearer ${CORRECT_KEY} ` },
          apiKeyConfig
        )
      ).ok
    ).toBe(true);
  });
});

describe("P5 regression seeds", () => {
  it("c7f033118-adjacent: missing API key stays deny (credential remove)", async () => {
    const denied = await resolveAtrClaimsFromHeaders({}, apiKeyConfig);
    expect(denied.ok).toBe(false);
    const still = await resolveAtrClaimsFromHeaders({ authorization: "Bearer " }, apiKeyConfig);
    expect(still.ok).toBe(false);
  });
});

describe("P5 audience fails closed", () => {
  it("matching audience allow → remove/corrupt every match → deny", () => {
    // Blank/whitespace audiences are ignored by idJagAudienceMatches (covered below);
    // this property needs non-blank shared values so the initial allow is meaningful.
    const nonBlank = fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0);
    fc.assert(
      fc.property(
        fc.array(nonBlank, { minLength: 1, maxLength: 4 }),
        fc.array(nonBlank, { minLength: 0, maxLength: 3 }),
        fc.string({ minLength: 1, maxLength: 8 }),
        (shared, extras, salt) => {
          const expected = [...shared];
          const audList = [...shared, ...extras.filter((e) => !shared.includes(e))];
          expect(idJagAudienceMatches({ aud: audList }, expected)).toBe(true);

          // Remove every matching entry.
          const withoutMatches = audList.filter((a) => !expected.includes(a));
          expect(
            idJagAudienceMatches(
              { aud: withoutMatches.length === 1 ? withoutMatches[0] : withoutMatches },
              expected
            )
          ).toBe(false);

          // Corrupt every matching entry.
          const corrupted = audList.map((a) => (expected.includes(a) ? `${a}-${salt}` : a));
          expect(
            idJagAudienceMatches(
              { aud: corrupted.length === 1 ? corrupted[0] : corrupted },
              expected
            )
          ).toBe(false);
        }
      ),
      { numRuns: 100 }
    );
  });

  it("ignores blank audience values on either side", () => {
    expect(idJagAudienceMatches({ aud: "" }, "")).toBe(false);
    expect(idJagAudienceMatches({ aud: "   " }, ["", "  "])).toBe(false);
    expect(
      idJagAudienceMatches({ aud: ["", "https://mcp.test/"] }, ["", "https://mcp.test/"])
    ).toBe(true);
    expect(idJagAudienceMatches({ aud: "https://mcp.test/" }, ["  ", "https://mcp.test/"])).toBe(
      true
    );
    expect(idJagAudienceMatches({ aud: " https://mcp.test/ " }, "https://mcp.test/")).toBe(true);
  });

  it("empty expected audience never matches", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.string({ minLength: 1, maxLength: 24 }),
          fc.array(fc.string({ minLength: 1, maxLength: 16 }), { maxLength: 4 })
        ),
        (aud) => {
          expect(idJagAudienceMatches({ aud }, [])).toBe(false);
        }
      ),
      { numRuns: 60 }
    );
  });

  it("matching resource allow → corrupt either side → mismatch", () => {
    fc.assert(
      fc.property(
        fc.webUrl(),
        fc.constantFrom("req" as const, "canon" as const, "both" as const),
        fc.string({ minLength: 1, maxLength: 6 }),
        (url, which, salt) => {
          expect(resourcesMatch(url, url)).toBe(true);
          const ok = Effect.runSync(
            resolveTokenAudienceEffect(url, url).pipe(
              Effect.map(() => true),
              Effect.catch(() => Effect.succeed(false))
            )
          );
          expect(ok).toBe(true);

          const corrupt = (s: string, tag: string) =>
            `${s.replace(/\/$/, "")}-x-${tag}-${salt.trim() || "z"}`;
          const nextReq = which === "canon" ? url : corrupt(url, "req");
          const nextCanon = which === "req" ? url : corrupt(url, "canon");
          expect(nextReq).not.toBe(nextCanon);
          expect(resourcesMatch(nextReq, nextCanon)).toBe(false);
          const after = Effect.runSync(
            resolveTokenAudienceEffect(nextReq, nextCanon).pipe(
              Effect.map(() => true),
              Effect.catch(() => Effect.succeed(false))
            )
          );
          expect(after).toBe(false);
        }
      ),
      { numRuns: 80 }
    );
  });
});
