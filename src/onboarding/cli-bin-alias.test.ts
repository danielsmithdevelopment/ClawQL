import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT_LIVE_DOCS_ORIGIN } from "clawql-core";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("ontologiql and clawql CLI bin entries", () => {
  it("point to the same entrypoint and print the same version", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      name: string;
      version: string;
      bin: Record<string, string>;
    };

    expect(pkg.bin.ontologiql).toBe("bin/clawql.mjs");
    expect(pkg.bin.clawql).toBe(pkg.bin.ontologiql);

    const binPath = join(repoRoot, pkg.bin.ontologiql);
    const distCli = join(repoRoot, "dist/onboarding/cli.js");
    const useBuiltBin = existsSync(distCli);
    const cliTs = join(repoRoot, "src/onboarding/cli.ts");
    const run = (argv0: string, args: string[]) =>
      spawnSync(
        process.execPath,
        useBuiltBin ? [binPath, ...args] : ["--import", "tsx", cliTs, ...args],
        {
          cwd: repoRoot,
          argv0,
          encoding: "utf8",
        }
      );

    const asOntologiql = run("ontologiql", ["--version"]);
    const asClawql = run("clawql", ["--version"]);

    expect(asOntologiql.status).toBe(0);
    expect(asClawql.status).toBe(0);
    expect(asOntologiql.stdout.trim()).toBe(`${pkg.name} ${pkg.version}`);
    expect(asClawql.stdout.trim()).toBe(asOntologiql.stdout.trim());
  }, 30_000);

  it("prints ontologiql commands in --help output", () => {
    const distCli = join(repoRoot, "dist/onboarding/cli.js");
    const binPath = join(repoRoot, "bin/clawql.mjs");
    const cliTs = join(repoRoot, "src/onboarding/cli.ts");
    const help = spawnSync(
      process.execPath,
      existsSync(distCli) ? [binPath, "--help"] : ["--import", "tsx", cliTs, "--help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
      }
    );

    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Ontologiql CLI");
    expect(help.stdout).toContain("ontologiql onboard");
    expect(help.stdout).toContain("ontologiql runner pair");
    expect(help.stdout).toContain(`${PRODUCT_LIVE_DOCS_ORIGIN}/agent-setup`);
  }, 30_000);
});
