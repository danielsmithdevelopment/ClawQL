import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSpec, resetSpecCache } from "clawql-api";

const here = dirname(fileURLToPath(import.meta.url));
const petA = join(here, "fixtures/minimal-petstore.json");
const petB = join(here, "fixtures/minimal-widgets.json");

const SPEC_ENV_KEYS = [
  "CLAWQL_SPEC_PATH",
  "CLAWQL_SPEC_PATHS",
  "CLAWQL_SPEC_URL",
  "CLAWQL_PROVIDER",
  "CLAWQL_INSTANCE_SPEC",
  "CLAWQL_BUNDLED_PROVIDERS",
  "CLAWQL_HOME",
  "CLAWQL_CATALOG_SQLITE_PATH",
] as const;

describe("loadSpec multi (CLAWQL_SPEC_PATHS)", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;

  beforeEach(() => {
    for (const key of SPEC_ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = mkdtempSync(join(tmpdir(), "clawql-multi-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_SPEC_PATHS = `${petA},${petB}`;
    resetSpecCache();
  });

  afterEach(() => {
    for (const key of SPEC_ENV_KEYS) {
      const v = saved[key];
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    rmSync(home, { recursive: true, force: true });
    resetSpecCache();
  });

  it("merges operations with specLabel and disambiguates duplicate ids", async () => {
    const loaded = await loadSpec();
    expect(loaded.multi).toBe(true);
    expect(loaded.openapis?.length).toBe(2);
    const ids = loaded.operations.map((o) => o.id).sort();
    expect(ids).toContain("listPets");
    expect(ids.some((id) => id.includes("createWidget") || id.includes("::"))).toBe(true);
    const labels = new Set(loaded.operations.map((o) => o.specLabel));
    expect(labels.size).toBeGreaterThanOrEqual(1);
    expect(loaded.operations.some((o) => o.id === "listPets")).toBe(true);
    expect(loaded.operations.some((o) => o.id === "createWidget")).toBe(true);
    expect(loaded.operations.every((o) => o.specLabel)).toBe(true);
  });
});

describe("loadSpec pack none + CLAWQL_SPEC_PATH (kind wire)", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;

  beforeEach(() => {
    for (const key of SPEC_ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = mkdtempSync(join(tmpdir(), "clawql-pack-none-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_INSTANCE_SPEC = JSON.stringify({ providers: { pack: "none" } });
    process.env.CLAWQL_SPEC_PATH = petA;
    resetSpecCache();
  });

  afterEach(() => {
    for (const key of SPEC_ENV_KEYS) {
      const v = saved[key];
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    rmSync(home, { recursive: true, force: true });
    resetSpecCache();
  });

  it("falls through empty pack to load the explicit OpenAPI path", async () => {
    const loaded = await loadSpec();
    expect(loaded.operations.some((o) => o.id === "listPets" || o.id === "patchItem")).toBe(true);
    expect(loaded.operations.length).toBeGreaterThan(0);
  });
});
