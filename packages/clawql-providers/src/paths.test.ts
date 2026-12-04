import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProvidersRoot } from "./paths.js";

describe("resolveProvidersRoot", () => {
  const prev = process.env.CLAWQL_PROVIDERS_ROOT;
  const temps: string[] = [];

  afterEach(() => {
    if (prev === undefined) delete process.env.CLAWQL_PROVIDERS_ROOT;
    else process.env.CLAWQL_PROVIDERS_ROOT = prev;
    for (const t of temps.splice(0)) {
      rmSync(t, { recursive: true, force: true });
    }
  });

  function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), "clawql-providers-root-"));
    temps.push(d);
    return d;
  }

  it("accepts a root that contains providers/", () => {
    const root = tmp();
    mkdirSync(join(root, "providers"));
    process.env.CLAWQL_PROVIDERS_ROOT = root;
    expect(resolveProvidersRoot()).toBe(root);
  });

  it("accepts a path whose basename is providers/", () => {
    const root = tmp();
    const providers = join(root, "providers");
    mkdirSync(providers);
    process.env.CLAWQL_PROVIDERS_ROOT = providers;
    expect(resolveProvidersRoot()).toBe(root);
  });

  it("throws on a typo path that exists but is not a providers tree", () => {
    const root = tmp();
    // Mimic CLAWQL_PROVIDERS_ROOT=/opt/clawql when only /opt/clawql exists
    // (no providers/ child) — must not silently resolve to dirname (/opt).
    mkdirSync(join(root, "clawql"));
    process.env.CLAWQL_PROVIDERS_ROOT = join(root, "clawql");
    expect(() => resolveProvidersRoot()).toThrow(/does not resolve to a providers tree/);
  });

  it("throws when the env path does not exist", () => {
    process.env.CLAWQL_PROVIDERS_ROOT = join(tmp(), "missing-nowhere");
    expect(() => resolveProvidersRoot()).toThrow(/does not resolve to a providers tree/);
  });
});
