/**
 * The same credit request arrives twice, with state in Postgres.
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
import { afterEach, beforeEach, describe } from "vitest";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import { repeatSuite } from "../testing/repeat-suite.js";

describe.skipIf(!stateDatabaseUrl())("a credit request that arrives twice, on Postgres", () => {
  const previousHome = process.env.CLAWQL_HOME;
  let home: string;
  beforeEach(async () => {
    await acquireStatePostgresTestLock();
    await truncateStateTableForTests();
    home = await mkdtemp(join(tmpdir(), "repeat-requests-pg-"));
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

  repeatSuite(() => ({
    ...process.env,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  }));
});
