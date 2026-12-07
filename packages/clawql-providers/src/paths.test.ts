import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildProvidersLock } from "./digest.js";
import {
  assertProvidersRootMatchesLock,
  clearProvidersVerifyOnLoadCache,
  resolveProvidersRoot,
  tryResolveClawqlMcpRoot,
  tryResolveClawqlProvidersPackageRoot,
} from "./paths.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("resolveProvidersRoot", () => {
  const prev = process.env.CLAWQL_PROVIDERS_ROOT;
  const temps: string[] = [];

  afterEach(() => {
    if (prev === undefined) delete process.env.CLAWQL_PROVIDERS_ROOT;
    else process.env.CLAWQL_PROVIDERS_ROOT = prev;
    clearProvidersVerifyOnLoadCache();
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
    expect(resolveProvidersRoot(here, { verifyOnLoad: false })).toBe(root);
  });

  it("accepts a path whose basename is providers/", () => {
    const root = tmp();
    const providers = join(root, "providers");
    mkdirSync(providers);
    process.env.CLAWQL_PROVIDERS_ROOT = providers;
    expect(resolveProvidersRoot(here, { verifyOnLoad: false })).toBe(root);
  });

  it("throws on a typo path that exists but is not a providers tree", () => {
    const root = tmp();
    // Mimic CLAWQL_PROVIDERS_ROOT=/opt/clawql when only /opt/clawql exists
    // (no providers/ child) — must not silently resolve to dirname (/opt).
    mkdirSync(join(root, "clawql"));
    process.env.CLAWQL_PROVIDERS_ROOT = join(root, "clawql");
    expect(() => resolveProvidersRoot(here, { verifyOnLoad: false })).toThrow(
      /does not resolve to a providers tree/
    );
  });

  it("throws when the env path does not exist", () => {
    process.env.CLAWQL_PROVIDERS_ROOT = join(tmp(), "missing-nowhere");
    expect(() => resolveProvidersRoot(here, { verifyOnLoad: false })).toThrow(
      /does not resolve to a providers tree/
    );
  });

  it("prefers clawql-mcp package root over a hoisted consumer providers/", () => {
    const consumer = tmp();
    const nm = join(consumer, "node_modules");
    const mcpRoot = join(nm, "clawql-mcp");
    const providersPkg = join(nm, "clawql-providers", "dist");
    mkdirSync(join(mcpRoot, "providers", "bundled"), { recursive: true });
    mkdirSync(providersPkg, { recursive: true });
    mkdirSync(join(consumer, "providers", "react"), { recursive: true });
    writeFileSync(join(mcpRoot, "package.json"), JSON.stringify({ name: "clawql-mcp" }));
    writeFileSync(
      join(nm, "clawql-providers", "package.json"),
      JSON.stringify({ name: "clawql-providers" })
    );
    writeFileSync(join(mcpRoot, "providers", "bundled", "openapi.yaml"), "openapi: 3.0.3\n");
    writeFileSync(join(consumer, "providers", "react", "x.tsx"), "export {}");

    delete process.env.CLAWQL_PROVIDERS_ROOT;
    const from = join(providersPkg, "index.js");
    writeFileSync(from, "export {};");
    const resolved = resolveProvidersRoot(dirname(from), { verifyOnLoad: false });
    expect(resolved).toBe(mcpRoot);
    expect(tryResolveClawqlMcpRoot(from)).toBe(mcpRoot);
  });

  it("falls back to clawql-providers when clawql-mcp has no providers/", () => {
    const consumer = tmp();
    const nm = join(consumer, "node_modules");
    const mcpRoot = join(nm, "clawql-mcp");
    const providersRoot = join(nm, "clawql-providers");
    const providersPkg = join(providersRoot, "dist");
    mkdirSync(mcpRoot, { recursive: true });
    mkdirSync(join(providersRoot, "providers", "bundled"), { recursive: true });
    mkdirSync(providersPkg, { recursive: true });
    mkdirSync(join(consumer, "providers", "react"), { recursive: true });
    writeFileSync(join(mcpRoot, "package.json"), JSON.stringify({ name: "clawql-mcp" }));
    writeFileSync(
      join(providersRoot, "package.json"),
      JSON.stringify({ name: "clawql-providers" })
    );
    writeFileSync(join(providersRoot, "providers", "bundled", "openapi.yaml"), "openapi: 3.0.3\n");
    writeFileSync(join(consumer, "providers", "react", "x.tsx"), "export {}");

    delete process.env.CLAWQL_PROVIDERS_ROOT;
    const from = join(providersPkg, "index.js");
    writeFileSync(from, "export {};");
    const resolved = resolveProvidersRoot(dirname(from), { verifyOnLoad: false });
    expect(resolved).toBe(providersRoot);
    expect(tryResolveClawqlProvidersPackageRoot(from)).toBe(providersRoot);
  });

  it("walk-up refuses a providers/ candidate under node_modules", () => {
    // Nested package tree under node_modules must not win over a monorepo-style
    // root that also has providers/ (step-4 walk only).
    const root = tmp();
    mkdirSync(join(root, "providers", "bundled"), { recursive: true });
    writeFileSync(join(root, "providers", "bundled", "openapi.yaml"), "openapi: 3.0.3\n");
    const underNm = join(root, "node_modules", "unrelated");
    mkdirSync(join(underNm, "providers"), { recursive: true });
    writeFileSync(join(underNm, "providers", "x.yaml"), "x: 1\n");
    const nested = join(underNm, "deep");
    mkdirSync(nested, { recursive: true });

    delete process.env.CLAWQL_PROVIDERS_ROOT;
    const resolved = resolveProvidersRoot(nested, { verifyOnLoad: false });
    expect(resolved).toBe(resolve(root));
    expect(resolved.split(/[/\\]/).includes("node_modules")).toBe(false);
  });

  it("verifies CLAWQL_PROVIDERS_ROOT against the lock on load", () => {
    const root = tmp();
    const providers = join(root, "providers", "demo");
    mkdirSync(providers, { recursive: true });
    writeFileSync(join(providers, "openapi.yaml"), "openapi: 3.0.3\n");
    const lock = buildProvidersLock(join(root, "providers"));
    const lockPath = join(root, "providers.lock.json");
    writeFileSync(lockPath, JSON.stringify(lock));

    process.env.CLAWQL_PROVIDERS_ROOT = root;
    clearProvidersVerifyOnLoadCache();
    expect(assertProvidersRootMatchesLock(root, lockPath).ok).toBe(true);

    writeFileSync(join(providers, "openapi.yaml"), "openapi: 3.1.0\n");
    clearProvidersVerifyOnLoadCache();
    expect(() => assertProvidersRootMatchesLock(root, lockPath)).toThrow(
      /failed providers.lock verify/
    );
  });
});

describe("tryResolveClawqlMcpRoot", () => {
  it("does not throw when clawql-mcp is not linked (monorepo checkout)", () => {
    // Workspace root is named clawql-mcp but is not under node_modules/clawql-mcp.
    expect(() => tryResolveClawqlMcpRoot(fileURLToPath(import.meta.url))).not.toThrow();
    expect(tryResolveClawqlMcpRoot(fileURLToPath(import.meta.url))).toBeUndefined();
  });
});
