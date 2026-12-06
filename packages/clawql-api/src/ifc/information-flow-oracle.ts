/**
 * TypeScript mirror of formal/lean/InformationFlow.lean — differential-test oracle.
 * Keep semantics in lockstep with the Lean model; proofs live in Lean, not here.
 *
 * This mirrors the *empty-config* core of production `mayFlow` (single destination),
 * including the first-party ClawQL family rule.
 */

import { Effect } from "effect";
import { PUBLIC_LABEL, type Label } from "./labels.js";

/** Lean `mem` / List.contains analogue. */
export function leanOracleMem(x: Label, xs: readonly Label[]): boolean {
  return xs.some((y) => y === x);
}

/** Lean `accumulateLabels`. */
export function leanOracleAccumulateLabels(acc: readonly Label[], news: readonly Label[]): Label[] {
  let out = [...acc];
  for (const n of news) {
    if (!leanOracleMem(n, out)) out = [...out, n];
  }
  return out;
}

/** Lean `isClawqlFirstParty` (prefix family; production strengthens via registry). */
export function leanOracleIsClawqlFirstParty(label: Label): boolean {
  const t = label.trim().toLowerCase();
  return t === "source:clawql" || t.startsWith("source:clawql-");
}

/**
 * Lean `mayFlow` — single destination, empty allow-list config + family rule.
 * Production multi-dest / allow-list config is exercised separately in session-ifc tests.
 */
export function leanOracleMayFlow(fromUnion: readonly Label[], dest: Label): boolean {
  if (fromUnion.length === 0) return true;
  if (dest === PUBLIC_LABEL) return true;
  const destFamily = leanOracleIsClawqlFirstParty(dest);
  return fromUnion.every(
    (lbl) =>
      lbl === PUBLIC_LABEL || lbl === dest || (destFamily && leanOracleIsClawqlFirstParty(lbl))
  );
}

/**
 * Lean `labelAllowed` / `mayFlowAllow` — explicit allow-list at one destination.
 *
 * Allow-list only: no first-party family fallback (unlike empty-config
 * `leanOracleMayFlow` / production `mayFlow` when `allowedSourcesByDest` is
 * unset). Differential tests must keep a map entry for `dest` so production
 * takes the same branch; widening to empty-config will diverge on
 * `source:clawql-*` family labels.
 */
export function leanOracleMayFlowAllow(
  fromUnion: readonly Label[],
  dest: Label,
  allowed: readonly Label[]
): boolean {
  if (fromUnion.length === 0) return true;
  if (dest === PUBLIC_LABEL) return true;
  if (leanOracleMem("*", allowed)) return true;
  return fromUnion.every((lbl) => lbl === PUBLIC_LABEL || leanOracleMem(lbl, allowed));
}

export function leanOracleWriteAllowed(fromUnion: readonly Label[], dest: Label): boolean {
  return leanOracleMayFlow(fromUnion, dest);
}

/** Effect wrappers for domain consistency. */
export const leanOracleMayFlowEffect = (
  fromUnion: readonly Label[],
  dest: Label
): Effect.Effect<boolean> => Effect.sync(() => leanOracleMayFlow(fromUnion, dest));

/** Fixtures shared with InformationFlow.lean `fixture_*` theorems. */
export const LEAN_IFC_FIXTURES: ReadonlyArray<{
  readonly name: string;
  readonly fromUnion: readonly Label[];
  readonly dest: Label;
  readonly expected: boolean;
}> = [
  { name: "empty_flows", fromUnion: [], dest: "source:slack", expected: true },
  { name: "public_dest", fromUnion: ["source:github"], dest: PUBLIC_LABEL, expected: true },
  {
    name: "same_source",
    fromUnion: ["source:github"],
    dest: "source:github",
    expected: true,
  },
  {
    name: "cross_source_blocked",
    fromUnion: ["source:github"],
    dest: "source:slack",
    expected: false,
  },
  {
    name: "public_label_ok",
    fromUnion: [PUBLIC_LABEL],
    dest: "source:slack",
    expected: true,
  },
  {
    name: "family_into_memory",
    fromUnion: ["source:clawql-skills"],
    dest: "source:clawql-memory",
    expected: true,
  },
  {
    name: "third_party_into_memory_blocked",
    fromUnion: ["source:github"],
    dest: "source:clawql-memory",
    expected: false,
  },
];
