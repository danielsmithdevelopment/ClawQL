/**
 * Property lock for CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN agreement gate.
 * Equal counts are not completeness — but skip must never fire when they disagree,
 * when opt-in is off, or when FULL_SCAN is on.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  catalogLooksComplete,
  indexFirstBodyLoadThreshold,
  shouldSkipFullVaultScan,
  type OkfIndexSurvey,
} from "./index-survey.js";

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const ENV_KEYS = [
  "CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN",
  "CLAWQL_MEMORY_RECALL_FULL_SCAN",
  "CLAWQL_MEMORY_RECALL_INDEX_FIRST",
] as const;

const saved: Record<string, string | undefined> = {};

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k]!;
  }
});

function captureEnv(): void {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
}

describe("walk-skip agreement gate property", () => {
  it("skip ⇔ opt-in ∧ !FULL_SCAN ∧ counts equal ∧ noteCount above threshold ∧ catalog hit", () => {
    captureEnv();
    const rnd = mulberry32(0x5c15_f5c0);
    for (let trial = 0; trial < 250; trial++) {
      const optIn = rnd() < 0.5;
      const forceFull = rnd() < 0.2;
      const noteCount = Math.floor(rnd() * 400);
      const dbCount =
        rnd() < 0.6 ? noteCount : noteCount + Math.floor(rnd() * 5) - 2;
      const hasHit = rnd() < 0.8;

      if (optIn) process.env.CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN = "1";
      else delete process.env.CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN;
      if (forceFull) process.env.CLAWQL_MEMORY_RECALL_FULL_SCAN = "1";
      else delete process.env.CLAWQL_MEMORY_RECALL_FULL_SCAN;
      delete process.env.CLAWQL_MEMORY_RECALL_INDEX_FIRST; // default on

      const survey: OkfIndexSurvey = {
        indexFound: true,
        indexPath: "Memory/index.md",
        noteCount,
        catalogHits: hasHit
          ? [{ title: "T", path: "Memory/t.md", score: 1 }]
          : [],
        recentLog: [],
        surveyTokenEstimate: 1,
      };

      const agree = catalogLooksComplete(survey, dbCount);
      const skip = shouldSkipFullVaultScan(survey, dbCount);

      if (!optIn || forceFull) expect(skip).toBe(false);
      else if (!agree) expect(skip).toBe(false);
      else if (noteCount <= indexFirstBodyLoadThreshold()) expect(skip).toBe(false);
      else if (!hasHit) expect(skip).toBe(false);
      else expect(skip).toBe(true);
    }
  });
});
