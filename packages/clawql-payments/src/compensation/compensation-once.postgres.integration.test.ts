/**
 * Agent deposits and cash-outs happen once, with state in Postgres.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { afterEach, beforeEach, describe, it } from "vitest";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import {
  PAY_ONCE_CASES,
  RECOVERY_CASES,
  runWithFakeStripe,
} from "../testing/compensation-once-cases.js";

describe.skipIf(!stateDatabaseUrl())("agent compensation happens once, on Postgres", () => {
  const previousHome = process.env.CLAWQL_HOME;
  let home: string;
  beforeEach(async () => {
    await acquireStatePostgresTestLock();
    await truncateStateTableForTests();
    home = await mkdtemp(join(tmpdir(), "compensation-once-pg-"));
    process.env.CLAWQL_HOME = home;
    resetPaymentsEffectRuntimeForTests();
  });
  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    if (previousHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = previousHome;
    await releaseStatePostgresTestLock().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  });

  for (const [name, run] of Object.entries({ ...PAY_ONCE_CASES, ...RECOVERY_CASES })) {
    it(
      name,
      async () => {
        await runWithFakeStripe(run, {
          ...process.env,
          CLAWQL_COMPENSATION_ENABLED: "1",
          CLAWQL_COMPENSATION_DIRECT: "1",
          CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
        });
      },
      60_000
    );
  }
});
