/**
 * Tests for scripts/check-customer-facing-wording.mjs (full T41b — PR A + PR B):
 * - imported banned strings are caught
 * - planted "ClawQL Cloud", "clawql.com", and "clawql <cmd>" fail on marketing
 *   pages, docs chrome, console pages, emails, manifests, and CLI help
 * - explicit allowlist ("built on ClawQL", package names, CLAWQL_* settings,
 *   ~/.ClawQL paths, and GitHub repo URLs) passes
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const checker = join(dirname(fileURLToPath(import.meta.url)), "check-customer-facing-wording.mjs");

function runChecker(args, cwd) {
  return spawnSync(process.execPath, [checker, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CLAWQL_WORDING_SCAN_ROOT: cwd },
  });
}

describe("customer-facing wording check", () => {
  it("passes its built-in --self-test", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-wording-self-"));
    try {
      const result = runChecker(["--self-test"], dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when a scanned page imports a banned customer-facing string", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-wording-import-"));
    try {
      mkdirSync(join(dir, "apps/www/src/lib"), { recursive: true });
      writeFileSync(
        join(dir, "apps/www/src/lib/identity.ts"),
        'export const PLANTED = "not wired for go-live";\n',
        "utf8"
      );
      writeFileSync(
        join(dir, "apps/www/src/lib/page.ts"),
        'import { PLANTED } from "./identity";\nexport const copy = PLANTED;\n',
        "utf8"
      );
      const result = runChecker([], dir);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(`${result.stdout}${result.stderr}`, /go-live/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails on a planted "ClawQL Cloud" across www, docs, console, emails, manifests, and CLI help', () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-wording-brand-"));
    try {
      mkdirSync(join(dir, "apps/www/src/app"), { recursive: true });
      mkdirSync(join(dir, "apps/docs-astro/public"), { recursive: true });
      mkdirSync(join(dir, "apps/dashboard/src/components"), { recursive: true });
      mkdirSync(join(dir, "apps/dashboard/public"), { recursive: true });
      mkdirSync(join(dir, "packages/clawql-payments/src/credits"), { recursive: true });
      mkdirSync(join(dir, "src/onboarding"), { recursive: true });

      writeFileSync(
        join(dir, "apps/www/src/app/page.tsx"),
        'export function Page() { return <h1>Welcome to ClawQL Cloud on clawql.com</h1> }\n',
        "utf8"
      );
      writeFileSync(
        join(dir, "apps/docs-astro/public/site.webmanifest"),
        JSON.stringify({ name: "ClawQL documentation", short_name: "ClawQL" }),
        "utf8"
      );
      writeFileSync(
        join(dir, "apps/dashboard/src/components/Header.tsx"),
        'export function Header() { return <h1>Welcome to ClawQL Cloud</h1> }\n',
        "utf8"
      );
      writeFileSync(
        join(dir, "apps/dashboard/public/manifest.webmanifest"),
        JSON.stringify({ name: "ClawQL Cloud", short_name: "ClawQL" }),
        "utf8"
      );
      writeFileSync(
        join(dir, "packages/clawql-payments/src/credits/team-invite-email.ts"),
        'export const subject = "You are invited to ClawQL";\n',
        "utf8"
      );
      writeFileSync(
        join(dir, "src/onboarding/cli.ts"),
        'export const help = "ClawQL onboarding — run clawql onboard";\n',
        "utf8"
      );

      const result = runChecker([], dir);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      const out = `${result.stdout}${result.stderr}`;
      assert.match(out, /page\.tsx.*legacy-brand-name/);
      assert.match(out, /page\.tsx.*legacy-brand-domain/);
      assert.match(out, /site\.webmanifest.*legacy-brand-name/);
      assert.match(out, /Header\.tsx.*legacy-brand-name/);
      assert.match(out, /manifest\.webmanifest.*legacy-brand-name/);
      assert.match(out, /team-invite-email\.ts.*legacy-brand-name/);
      assert.match(out, /cli\.ts.*legacy-brand-name/);
      assert.match(out, /cli\.ts.*legacy-cli-command/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows Ontologiql, built on ClawQL, package names, CLAWQL_* settings, ~/.ClawQL, and GitHub repo URLs", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-wording-allow-"));
    try {
      mkdirSync(join(dir, "apps/www/src/app"), { recursive: true });
      writeFileSync(
        join(dir, "apps/www/src/app/page.tsx"),
        [
          "export default function Page() {",
          '  const repo = "https://github.com/danielsmithdevelopment/ClawQL";',
          '  const pkg = "npm install -g clawql-mcp";',
          '  const env = "Set CLAWQL_CONSOLE_ORIGIN=https://cloud.ontologiql.com and ~/.ClawQL/vault";',
          '  const site = "https://ontologiql.com and https://docs.ontologiql.com";',
          "  return <p>Ontologiql, built on ClawQL. {repo} {pkg} {env} {site}</p>;",
          "}",
          "",
        ].join("\n"),
        "utf8"
      );
      const result = runChecker([], dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
