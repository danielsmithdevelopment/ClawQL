import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getProcessWormService, resetProcessWormForTests } from "clawql-audit";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startConsoleWorm } from "./console-worm";

describe("startConsoleWorm", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, {
      CLAWQL_HOME: mkdtempSync(join(tmpdir(), "clawql-console-worm-")),
      CLAWQL_WORM_RECONCILE_MS: "0",
    });
    for (const name of ["CLAWQL_WORM_ENABLED", "CLAWQL_WORM_REQUIRED", "CLAWQL_TIER"]) {
      delete process.env[name];
    }
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });
  afterEach(async () => {
    await Effect.runPromise(resetProcessWormForTests());
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    vi.restoreAllMocks();
  });

  it("starts the trail without any setting", async () => {
    await startConsoleWorm();
    expect(getProcessWormService()).not.toBeNull();
  });

  it("does not start it when WORM is switched off", async () => {
    process.env.CLAWQL_WORM_ENABLED = "0";
    await startConsoleWorm();
    expect(getProcessWormService()).toBeNull();
  });

  it.each([{ CLAWQL_MANAGED_MULTI_TENANT: "1" }, { CLAWQL_WORM_REQUIRED: "1" }])(
    "stops the console when the trail cannot start, with %o",
    async (env) => {
      Object.assign(process.env, env, { CLAWQL_WORM_REMOTE: "s3" });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const stop = vi.fn();
      await startConsoleWorm(process.env, stop);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls.flat().join()).toMatch(
        /did not start: .*CLAWQL_WORM_S3_BUCKET.*Refusing to start/
      );
    }
  );

  it.each([
    ["starts", { CLAWQL_MANAGED_MULTI_TENANT: "1" }, 0],
    ["stops", { CLAWQL_MANAGED_MULTI_TENANT: "1", CLAWQL_WORM_REQUIRED: "1" }, 1],
  ])("%s while the WORM database is down, with %o", async (_, env, stops) => {
    Object.assign(process.env, env, {
      CLAWQL_WORM_POSTGRES_URL: "postgres://nobody@127.0.0.1:1/none",
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const lines = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stop = vi.fn();
    await startConsoleWorm(process.env, stop);
    expect(stop).toHaveBeenCalledTimes(stops);
    const output = lines.mock.calls.flat().join("");
    expect(output.includes("not reachable (ECONNREFUSED), trying again")).toBe(stops === 0);
  });

  it("only reports it on a single-company install", async () => {
    process.env.CLAWQL_WORM_REMOTE = "s3";
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = vi.fn();
    await startConsoleWorm(process.env, stop);
    expect(stop).not.toHaveBeenCalled();
    expect(errors.mock.calls.flat().join()).toContain("CLAWQL_WORM_S3_BUCKET");
  });
});
