/**
 * P5 — Auth fails closed (credential + audience slices).
 *
 * Metamorphic: a denied API-key presentation stays denied after removing or
 * corrupting the credential; a mismatched resource audience stays mismatched
 * after corrupting either side. Seeds touch dashboard AA series + ATR; this
 * file covers the shared gateway / MCP resource decision cores.
 */
import { Effect } from "effect";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveAtrClaimsFromHeaders, type GatewayAuthConfig } from "./gateway.js";
import { idJagAudienceMatches } from "./inbound/id-jag.js";
import { resolveTokenAudienceEffect, resourcesMatch } from "./inbound/protected-resource.js";

const apiKeyConfig: GatewayAuthConfig = {
  mode: "apiKey",
  apiKey: "clawql-static-key-correct",
};

function mutateCredential(presented: string, mode: "remove" | "corrupt", salt: string): string {
  if (mode === "remove") return "";
  if (!presented) return `bad-${salt}`;
  const i = salt.length % Math.max(1, presented.length);
  const ch = presented[i] === "a" ? "b" : "a";
  return `${presented.slice(0, i)}${ch}${presented.slice(i + 1)}`;
}

describe("P5 gateway credential fails closed", () => {
  it("removing or corrupting an invalid API key never turns deny into allow", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 48 }),
        fc.constantFrom(
          "authorization" as const,
          "x-api-key" as const,
          "x-clawql-api-key" as const
        ),
        fc.constantFrom("remove" as const, "corrupt" as const),
        fc.string({ minLength: 1, maxLength: 8 }),
        (raw, header, mode, salt) => {
          // Exclude the exact correct key so the baseline is a deny.
          const presented = raw === apiKeyConfig.apiKey ? `${raw}-x` : raw;
          const headers =
            header === "authorization"
              ? { authorization: presented ? `Bearer ${presented}` : "" }
              : { [header]: presented };
          const baseline = resolveAtrClaimsFromHeaders(headers, apiKeyConfig);
          if (baseline.ok) return;

          const mutated = mutateCredential(presented, mode, salt);
          const nextHeaders =
            header === "authorization"
              ? { authorization: mutated ? `Bearer ${mutated}` : "" }
              : { [header]: mutated };
          const after = resolveAtrClaimsFromHeaders(nextHeaders, apiKeyConfig);
          expect(after.ok).toBe(false);
        }
      ),
      { numRuns: 150 }
    );
  });
});

describe("P5 regression seeds", () => {
  it("c7f033118-adjacent: missing API key stays deny (credential remove)", () => {
    const denied = resolveAtrClaimsFromHeaders({}, apiKeyConfig);
    expect(denied.ok).toBe(false);
    const still = resolveAtrClaimsFromHeaders({ authorization: "Bearer " }, apiKeyConfig);
    expect(still.ok).toBe(false);
  });
});

describe("P5 audience fails closed", () => {
  it("corrupting a mismatched resource never turns mismatch into allow", () => {
    fc.assert(
      fc.property(
        fc.webUrl(),
        fc.webUrl(),
        fc.constantFrom("req" as const, "canon" as const, "both" as const),
        fc.string({ minLength: 1, maxLength: 6 }),
        (a, b, which, salt) => {
          const requested = a;
          const canonical = a === b ? `${b}/${salt}` : b;
          const baseline = Effect.runSync(
            resolveTokenAudienceEffect(requested, canonical).pipe(
              Effect.map(() => true),
              Effect.catch(() => Effect.succeed(false))
            )
          );
          if (baseline) return;
          expect(resourcesMatch(requested, canonical)).toBe(false);

          const corrupt = (s: string) => `${s.replace(/\/$/, "")}-x-${salt}`;
          const nextReq = which === "canon" ? requested : corrupt(requested);
          const nextCanon = which === "req" ? canonical : corrupt(canonical);
          const after = Effect.runSync(
            resolveTokenAudienceEffect(nextReq, nextCanon).pipe(
              Effect.map(() => true),
              Effect.catch(() => Effect.succeed(false))
            )
          );
          expect(after).toBe(false);
          expect(resourcesMatch(nextReq, nextCanon)).toBe(false);
        }
      ),
      { numRuns: 100 }
    );
  });

  it("removing or corrupting JWT aud never turns a deny into an allow (idJagAudienceMatches)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 24 }), { minLength: 0, maxLength: 4 }),
        fc.array(fc.string({ minLength: 1, maxLength: 24 }), { minLength: 1, maxLength: 3 }),
        fc.nat({ max: 4 }),
        fc.string({ minLength: 1, maxLength: 6 }),
        (audList, expected, idx, salt) => {
          const payload = { aud: audList.length === 1 ? audList[0] : audList };
          const baseline = idJagAudienceMatches(payload, expected);
          if (baseline) return;

          // Remove one aud entry.
          if (audList.length > 0) {
            const i = idx % audList.length;
            const removed = audList.filter((_, j) => j !== i);
            expect(
              idJagAudienceMatches({ aud: removed.length === 1 ? removed[0] : removed }, expected)
            ).toBe(false);
          } else {
            expect(idJagAudienceMatches({ aud: undefined }, expected)).toBe(false);
          }

          // Corrupt one aud entry (or inject junk when empty).
          if (audList.length > 0) {
            const i = idx % audList.length;
            const corrupted = audList.map((a, j) => (j === i ? `${a}-${salt}` : a));
            expect(
              idJagAudienceMatches(
                { aud: corrupted.length === 1 ? corrupted[0] : corrupted },
                expected
              )
            ).toBe(false);
          } else {
            expect(idJagAudienceMatches({ aud: `foreign-${salt}` }, expected)).toBe(false);
          }
        }
      ),
      { numRuns: 150 }
    );
  });
});
