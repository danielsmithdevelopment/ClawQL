import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import {
  PAY_ONCE_CASES,
  RECOVERY_CASES,
  runWithFakeStripe,
} from "../testing/compensation-once-cases.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "compensation-once-"));
  resetPaymentsEffectRuntimeForTests();
});
afterEach(async () => {
  resetPaymentsEffectRuntimeForTests();
  await rm(home, { recursive: true, force: true });
});

describe("agent compensation happens once", () => {
  for (const [name, run] of Object.entries({ ...PAY_ONCE_CASES, ...RECOVERY_CASES })) {
    it(
      name,
      async () => {
        await runWithFakeStripe(run, {
          ...process.env,
          CLAWQL_HOME: home,
          CLAWQL_STATE_DATABASE_URL: undefined,
          CLAWQL_COMPENSATION_ENABLED: "1",
          CLAWQL_COMPENSATION_DIRECT: "1",
          CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
        });
      },
      60_000
    );
  }
});
