import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  labelFromSpecPath,
  labelFromSpecPathEffect,
  loadSpec,
  resetSpecCache,
} from "./spec-loader.js";

const here = dirname(fileURLToPath(import.meta.url));
const petstore = join(here, "fixtures/minimal-petstore.json");

describe("labelFromSpecPath", () => {
  it("uses the parent directory of a spec file", () => {
    expect(labelFromSpecPath("/x/compute-v1/discovery.json")).toBe("compute-v1");
    expect(labelFromSpecPath("/x/my-api/openapi.yaml")).toBe("my-api");
  });

  it("keeps mixed-case and underscore spelling from the path", () => {
    expect(labelFromSpecPath("/x/Compute-V1/openapi.yaml")).toBe("Compute-V1");
    expect(labelFromSpecPath("/x/my_api/openapi.yaml")).toBe("my_api");
    expect(labelFromSpecPath("my_api.yaml")).toBe("my_api");
    expect(labelFromSpecPath("/x/petstore-v1.2/openapi.yaml")).toBe("petstore-v1.2");
  });

  it("allows long folder names that are not reserved", () => {
    const long = `svc-${"a".repeat(80)}`;
    expect(labelFromSpecPath(`/x/${long}/openapi.yaml`)).toBe(long);
  });

  it("rejects reserved parents after NFKC / lower / underscore normalisation", () => {
    expect(() => labelFromSpecPath("/x/clawql-memory/openapi.yaml")).toThrow(/reserved/i);
    expect(() => labelFromSpecPath("/x/ClawQL-Memory/openapi.yaml")).toThrow(/reserved/i);
    expect(() => labelFromSpecPath("/x/Clawql_Memory/openapi.yaml")).toThrow(/reserved/i);
    expect(() => labelFromSpecPath("/x/public/openapi.json")).toThrow(/reserved/i);
    expect(() => labelFromSpecPath("/x/clawql/spec.yaml")).toThrow(/reserved/i);
    expect(() => labelFromSpecPath("/x/source-github/openapi.yaml")).toThrow(/reserved/i);
  });

  it("labelFromSpecPathEffect is the same check", async () => {
    await expect(
      Effect.runPromise(labelFromSpecPathEffect("/x/clawql-memory/openapi.yaml"))
    ).rejects.toThrow(/reserved/i);
    await expect(
      Effect.runPromise(labelFromSpecPathEffect("/x/my_api/openapi.yaml"))
    ).resolves.toBe("my_api");
  });
});

describe("CLAWQL_SPEC_PATHS reserved labels", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;
  const keys = [
    "CLAWQL_SPEC_PATH",
    "CLAWQL_SPEC_PATHS",
    "CLAWQL_SPEC_URL",
    "CLAWQL_PROVIDER",
    "CLAWQL_INSTANCE_SPEC",
    "CLAWQL_BUNDLED_PROVIDERS",
    "CLAWQL_HOME",
    "CLAWQL_CATALOG_SQLITE_PATH",
  ] as const;

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = mkdtempSync(join(tmpdir(), "clawql-spec-label-"));
    process.env.CLAWQL_HOME = home;
    resetSpecCache();
  });

  afterEach(() => {
    for (const key of keys) {
      const v = saved[key];
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    rmSync(home, { recursive: true, force: true });
    resetSpecCache();
  });

  it("refuses a spec whose parent directory is a reserved IFC id", async () => {
    const dir = join(home, "clawql-memory");
    mkdirSync(dir);
    copyFileSync(petstore, join(dir, "openapi.json"));
    process.env.CLAWQL_SPEC_PATHS = join(dir, "openapi.json");
    resetSpecCache();
    await expect(loadSpec()).rejects.toThrow(/reserved/i);
  });

  it("loads a spec whose parent directory uses underscores", async () => {
    const dir = join(home, "my_api");
    mkdirSync(dir);
    copyFileSync(petstore, join(dir, "openapi.json"));
    process.env.CLAWQL_SPEC_PATHS = join(dir, "openapi.json");
    resetSpecCache();
    const loaded = await loadSpec();
    expect(loaded.operations.some((op) => op.specLabel === "my_api")).toBe(true);
  });
});
