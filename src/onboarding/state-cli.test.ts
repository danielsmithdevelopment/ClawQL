import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { runStateMigrate } from "./state-cli.js";

const dbUrl = stateDatabaseUrl();

describe("clawql state migrate", () => {
  it("refuses to run without --from-files", async () => {
    expect(await runStateMigrate({})).toBe(1);
  });
});

describe.skipIf(!dbUrl)("clawql state migrate --from-files", () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("migrates a store and is safe to run twice", async () => {
    saved.CLAWQL_HOME = process.env.CLAWQL_HOME;
    saved.CLAWQL_STATE_DATABASE_URL = process.env.CLAWQL_STATE_DATABASE_URL;
    saved.CLAWQL_STATE_SYSTEM_DATABASE_URL = process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    await mkdir(join(home, "Auth"), { recursive: true });
    await writeFile(
      join(home, "Auth", "identities.json"),
      `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`
    );
    expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
    expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
  });

  it("migrates --home when CLAWQL_HOME points at a different directory", async () => {
    saved.CLAWQL_HOME = process.env.CLAWQL_HOME;
    saved.CLAWQL_STATE_DATABASE_URL = process.env.CLAWQL_STATE_DATABASE_URL;
    saved.CLAWQL_STATE_SYSTEM_DATABASE_URL = process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    const otherHome = await mkdtemp(join(tmpdir(), "clawql-state-cli-other-"));
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-home-"));
    process.env.CLAWQL_HOME = otherHome;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    await mkdir(join(home, "Auth"), { recursive: true });
    await writeFile(
      join(home, "Auth", "identities.json"),
      `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`
    );
    expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
  });

  it("stops when a store file is corrupt", async () => {
    saved.CLAWQL_HOME = process.env.CLAWQL_HOME;
    saved.CLAWQL_STATE_DATABASE_URL = process.env.CLAWQL_STATE_DATABASE_URL;
    saved.CLAWQL_STATE_SYSTEM_DATABASE_URL = process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-corrupt-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    await mkdir(join(home, "Auth"), { recursive: true });
    await writeFile(join(home, "Auth", "identities.json"), '{"half":', "utf8");
    expect(await runStateMigrate({ fromFiles: true, home })).toBe(1);
  });
});
