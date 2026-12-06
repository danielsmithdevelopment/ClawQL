/**
 * P11 — Label growth and IFC family (optimization review).
 *
 * Seeds / landed fixes: `984aebceb` (Lean stub + differential), `a6ec93dea`
 * (session IFC ADR 0015), `06e0e6f03` (first-party → memory_ingest),
 * `dccb92bf6` (stop squatting; Lean family rule), `409f5ae4c` (DD1/DD2 public
 * sinks + quarantine).
 *
 * Generators include `public`, real `source:clawql-*` (registry), squat
 * `source:clawql-*` outside the registry, reserved bare ids, and third-party
 * labels. Lean oracle is used where prefix and registry agree; on squat
 * prefix labels production must stay stricter.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { NATIVE_FIRST_PARTY_SPEC_LABELS } from "../governance/native-tool-policy.js";
import { assertSafeSourceId, isReservedSourceId } from "../spec/custom-sources-security.js";
import {
  LEAN_IFC_FIXTURES,
  leanOracleAccumulateLabels,
  leanOracleIsClawqlFirstParty,
  leanOracleMayFlow,
  leanOracleMayFlowAllow,
  leanOracleMem,
} from "./information-flow-oracle.js";
import {
  emptyIfcFlowConfig,
  isClawqlFirstPartyLabel,
  mayFlow,
  PUBLIC_LABEL,
  type IfcFlowConfig,
  type Label,
} from "./labels.js";
import {
  accumulateSessionLabelsSync,
  clearAllSessionLabelsSync,
  getSessionLabelsSync,
} from "./session-label-store.js";

afterEach(() => {
  clearAllSessionLabelsSync();
});

const FAMILY_LABELS: readonly Label[] = [...NATIVE_FIRST_PARTY_SPEC_LABELS].map(
  (s) => `source:${s}` as Label
);

const THIRD_PARTY: readonly Label[] = [
  "source:github",
  "source:slack",
  "source:jira",
  "source:unknown",
  "source:acme-crm",
];

/** Labels where Lean prefix-family and production registry-family agree. */
const AGREEMENT_POOL: readonly Label[] = [PUBLIC_LABEL, ...FAMILY_LABELS, ...THIRD_PARTY];

const RESERVED_BARE_IDS = [
  "public",
  "clawql",
  "clawql-notes",
  "clawql-memory",
  "source-github",
] as const;

const slugArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);

const squatFamilyLabelArb: fc.Arbitrary<Label> = slugArb
  .filter((s) => !NATIVE_FIRST_PARTY_SPEC_LABELS.has(`clawql-${s}`))
  .map((s) => `source:clawql-${s}` as Label);

const agreementLabelArb = fc.constantFrom(...AGREEMENT_POOL);

const labelBagArb = fc.uniqueArray(agreementLabelArb, { minLength: 0, maxLength: 5 });

function productionMayFlowSingle(fromUnion: readonly Label[], dest: Label): boolean {
  return mayFlow(new Set(fromUnion), new Set([dest]), emptyIfcFlowConfig());
}

function isSubset(small: ReadonlySet<Label>, big: ReadonlySet<Label>): boolean {
  for (const x of small) {
    if (!big.has(x)) return false;
  }
  return true;
}

describe("P11 label growth and IFC family", () => {
  it("Lean fixtures still hold for production and oracle", () => {
    for (const f of LEAN_IFC_FIXTURES) {
      expect(leanOracleMayFlow(f.fromUnion, f.dest), f.name).toBe(f.expected);
      expect(productionMayFlowSingle(f.fromUnion, f.dest), f.name).toBe(f.expected);
    }
  });

  it("session accumulate: labels only grow (production store)", () => {
    fc.assert(
      fc.property(fc.array(labelBagArb, { minLength: 1, maxLength: 6 }), (batches) => {
        clearAllSessionLabelsSync();
        const key = "p11-grow";
        let prior = new Set<Label>();
        for (const news of batches) {
          const after = accumulateSessionLabelsSync(key, news);
          expect(isSubset(prior, after)).toBe(true);
          for (const n of news) {
            if (n.trim()) expect(after.has(n)).toBe(true);
          }
          prior = new Set(after);
        }
        expect(getSessionLabelsSync(key)).toEqual(prior);
      }),
      { numRuns: 80 }
    );
  });

  it("Lean accumulate oracle: labels only grow and agrees with Set union", () => {
    fc.assert(
      fc.property(labelBagArb, labelBagArb, (acc, news) => {
        const after = leanOracleAccumulateLabels(acc, news);
        for (const l of acc) {
          expect(leanOracleMem(l, after)).toBe(true);
        }
        const asSet = new Set([...acc, ...news]);
        expect(new Set(after)).toEqual(asSet);
        expect(after.length).toBe(asSet.size);
      }),
      { numRuns: 100 }
    );
  });

  it("mayFlow is monotone under from-set growth (production + Lean)", () => {
    fc.assert(
      fc.property(labelBagArb, labelBagArb, agreementLabelArb, (from, extra, dest) => {
        const fromPrime = [...new Set([...from, ...extra])];
        // Adding labels never enables a previously blocked flow.
        if (productionMayFlowSingle(fromPrime, dest)) {
          expect(productionMayFlowSingle(from, dest)).toBe(true);
        }
        if (leanOracleMayFlow(fromPrime, dest)) {
          expect(leanOracleMayFlow(from, dest)).toBe(true);
        }
        // Equivalently: if the smaller set is blocked, the larger is blocked.
        if (!productionMayFlowSingle(from, dest)) {
          expect(productionMayFlowSingle(fromPrime, dest)).toBe(false);
        }
        if (!leanOracleMayFlow(from, dest)) {
          expect(leanOracleMayFlow(fromPrime, dest)).toBe(false);
        }
      }),
      { numRuns: 150 }
    );
  });

  it("mayFlow from-set growth stays monotone under a random allowlist", () => {
    const allowArb = fc.uniqueArray(agreementLabelArb, { minLength: 0, maxLength: 6 });
    fc.assert(
      fc.property(
        labelBagArb,
        labelBagArb,
        agreementLabelArb,
        allowArb,
        (from, extra, dest, allow) => {
          fc.pre(dest !== PUBLIC_LABEL);
          const cfg: IfcFlowConfig = {
            publicDestinations: new Set(),
            allowedSourcesByDest: new Map([[dest, new Set(allow)]]),
          };
          const fromPrime = [...new Set([...from, ...extra])];
          const small = mayFlow(new Set(from), new Set([dest]), cfg);
          const large = mayFlow(new Set(fromPrime), new Set([dest]), cfg);
          // Growing the from-set never enables a previously blocked flow.
          if (large) expect(small).toBe(true);
          if (!small) expect(large).toBe(false);
        }
      ),
      { numRuns: 200 }
    );
  });

  it("mayFlow is monotone under allowlist growth (A ⊆ A′)", () => {
    // If dest has allow-list A and A ⊆ A′, any flow allowed under A stays
    // allowed under A′. Shrinking the allow-list must never enable a flow.
    const sourcePoolArb = fc.uniqueArray(agreementLabelArb, { minLength: 1, maxLength: 6 });
    fc.assert(
      fc.property(
        agreementLabelArb,
        labelBagArb,
        sourcePoolArb,
        fc.subarray([...AGREEMENT_POOL], { minLength: 0 }),
        (dest, from, allowBase, allowExtra) => {
          fc.pre(dest !== PUBLIC_LABEL);
          const A = new Set<Label>(allowBase);
          const APrime = new Set<Label>([...allowBase, ...allowExtra]);
          expect(isSubset(A, APrime)).toBe(true);

          const cfg = (allowed: ReadonlySet<Label>): IfcFlowConfig => ({
            publicDestinations: new Set(),
            allowedSourcesByDest: new Map([[dest, allowed]]),
          });

          const underA = mayFlow(new Set(from), new Set([dest]), cfg(A));
          const underAPrime = mayFlow(new Set(from), new Set([dest]), cfg(APrime));
          if (underA) expect(underAPrime).toBe(true);
          if (!underAPrime) expect(underA).toBe(false);
        }
      ),
      { numRuns: 200 }
    );
  });

  it("production ≡ Lean on the agreement pool (empty config, single dest)", () => {
    fc.assert(
      fc.property(labelBagArb, agreementLabelArb, (from, dest) => {
        expect(productionMayFlowSingle(from, dest)).toBe(leanOracleMayFlow(from, dest));
      }),
      { numRuns: 200 }
    );
  });

  it("production ≡ Lean mayFlowAllow under random allowlists", () => {
    // Lean mayFlowAllow has no first-party family rule. Agreement holds only
    // because we always put `dest` in allowedSourcesByDest, so production
    // takes the allow-list branch and never the family fallback. Do not drop
    // that map entry or compare against empty-config mayFlow — native labels
    // like source:clawql-memory would then diverge and look like a flake.
    const allowArb = fc.uniqueArray(agreementLabelArb, { minLength: 0, maxLength: 6 });
    fc.assert(
      fc.property(labelBagArb, agreementLabelArb, allowArb, (from, dest, allow) => {
        const cfg: IfcFlowConfig = {
          publicDestinations: new Set(),
          allowedSourcesByDest: new Map([[dest, new Set(allow)]]),
        };
        const prod = mayFlow(new Set(from), new Set([dest]), cfg);
        const lean = leanOracleMayFlowAllow(from, dest, allow);
        expect(prod).toBe(lean);
      }),
      { numRuns: 250 }
    );
  });

  it("squat source:clawql-* stays outside production family; never allows more than Lean", () => {
    fc.assert(
      fc.property(
        squatFamilyLabelArb,
        fc.constantFrom(...FAMILY_LABELS),
        labelBagArb,
        (squat, familyDest, extra) => {
          expect(leanOracleIsClawqlFirstParty(squat)).toBe(true);
          expect(isClawqlFirstPartyLabel(squat)).toBe(false);

          const from = [...new Set([squat, ...extra])];
          const prod = productionMayFlowSingle(from, familyDest);
          const lean = leanOracleMayFlow(from, familyDest);
          // Production must not allow a flow Lean rejects.
          if (!lean) expect(prod).toBe(false);
          // Squat alone into a real family sink is blocked in production.
          expect(productionMayFlowSingle([squat], familyDest)).toBe(false);
        }
      ),
      { numRuns: 80 }
    );
  });

  it("reserved and squat bare ids are rejected by assertSafeSourceId", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...RESERVED_BARE_IDS),
          slugArb.map((s) => `clawql-${s}`),
          fc.constant("public"),
          fc.constant("clawql")
        ),
        (id) => {
          expect(isReservedSourceId(id)).toBe(true);
          expect(() => assertSafeSourceId(id)).toThrow(/reserved/i);
        }
      ),
      { numRuns: 60 }
    );
  });

  it("safe third-party ids are accepted", () => {
    fc.assert(
      fc.property(
        slugArb.filter(
          (s) =>
            !isReservedSourceId(s) && !s.startsWith("clawql") && s !== "public" && s !== "source"
        ),
        (id) => {
          expect(assertSafeSourceId(id)).toBe(id);
        }
      ),
      { numRuns: 40 }
    );
  });

  it("public destination always accepts agreement-pool from-sets", () => {
    fc.assert(
      fc.property(labelBagArb, (from) => {
        expect(productionMayFlowSingle(from, PUBLIC_LABEL)).toBe(true);
        expect(leanOracleMayFlow(from, PUBLIC_LABEL)).toBe(true);
      }),
      { numRuns: 40 }
    );
  });
});
