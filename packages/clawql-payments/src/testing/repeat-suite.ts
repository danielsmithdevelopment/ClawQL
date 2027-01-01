import { expect, it } from "vitest";
import {
  balancesAfterRepeat,
  expectedBalances,
  prepareRepeat,
  REPEAT_ACTIONS,
  REPEAT_WAYS,
  WITHOUT_KEY,
} from "./repeat-actions.js";

/** Sends every credit action more than once, in every way, and checks that it counted once. */
export function repeatSuite(envForTest: () => NodeJS.ProcessEnv): void {
  for (const [name, action] of Object.entries(REPEAT_ACTIONS)) {
    for (const [way, repeat] of Object.entries(REPEAT_WAYS)) {
      it(`${name}, ${way}`, async () => {
        const env = envForTest();
        await prepareRepeat(env, action);
        await repeat(name, env);
        expect(await balancesAfterRepeat(env)).toEqual(expectedBalances(action));
      }, 60_000);
    }
  }

  it.each(Object.entries(WITHOUT_KEY))("%s without a key is refused", async (_name, run) => {
    const env = envForTest();
    await prepareRepeat(env);
    const refusal = await run(env).then(
      () => "accepted",
      (error: Error & { reason?: string }) => error.reason ?? error.message
    );
    expect(refusal).toContain("idempotencyKey");
    expect(await balancesAfterRepeat(env)).toEqual(expectedBalances({ changes: {} }));
  });
}
