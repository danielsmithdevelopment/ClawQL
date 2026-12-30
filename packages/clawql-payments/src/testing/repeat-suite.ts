import { expect, it } from "vitest";
import {
  balancesAfterRepeat,
  expectedBalances,
  prepareRepeat,
  REPEAT_ACTIONS,
  REPEAT_WAYS,
  type RepeatWay,
} from "./repeat-actions.js";

/** Sends every credit action more than once, in every way, and checks that it counted once. */
export function repeatSuite(envForTest: () => NodeJS.ProcessEnv): void {
  for (const [name, action] of Object.entries(REPEAT_ACTIONS)) {
    for (const [way, repeat] of Object.entries(REPEAT_WAYS) as [
      RepeatWay,
      (typeof REPEAT_WAYS)[RepeatWay],
    ][]) {
      if (action.skipWays?.includes(way)) continue;
      const isKnownProblem =
        action.knownProblem && (!action.problemWays || action.problemWays.includes(way));
      const test = isKnownProblem ? it.fails : it;
      test(`${isKnownProblem ? "KNOWN PROBLEM: " : ""}${name}, ${way}`, async () => {
        const env = envForTest();
        await prepareRepeat(env, action);
        await repeat(name, env);
        expect(await balancesAfterRepeat(env)).toEqual(expectedBalances(action));
      }, 60_000);
    }
  }
}
