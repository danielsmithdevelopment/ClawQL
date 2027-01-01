import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const root = process.cwd();
let dir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it("reports clawql-mcp's version when the provider specs live in another package", async () => {
  dir = mkdtempSync(join(tmpdir(), "npm-version-"));
  mkdirSync(join(dir, "providers"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "clawql-providers", version: "0.2.0" })
  );
  vi.stubEnv("CLAWQL_PROVIDERS_ROOT", dir);
  vi.resetModules();

  const { NPM_PACKAGE_VERSION } = await import("./npm-version.js");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
    version: string;
  };
  expect(NPM_PACKAGE_VERSION).toBe(version);
});
