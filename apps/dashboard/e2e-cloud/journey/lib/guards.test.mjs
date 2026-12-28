import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { assertHarnessOff, harnessFlagsSet, redactSecrets } from "./guards.mjs";

const here = dirname(fileURLToPath(import.meta.url));

describe("launch journey guards", () => {
  it("refuses CLAWQL_E2E_HARNESS=1", () => {
    assert.deepEqual(harnessFlagsSet({ CLAWQL_E2E_HARNESS: "1" }), ["CLAWQL_E2E_HARNESS"]);
    assert.throws(() => assertHarnessOff({ CLAWQL_E2E_HARNESS: "1" }), /CLAWQL_E2E_HARNESS/);
  });

  it("allows a production-shaped env with the harness flags unset", () => {
    assert.doesNotThrow(() =>
      assertHarnessOff({
        NODE_ENV: "production",
        CLAWQL_CONSOLE_SURFACE: "managed",
        CLAWQL_MANAGED_MULTI_TENANT: "1",
      })
    );
  });

  it("redacts tokens from evidence text", () => {
    const token = "clrnr_exampletokenvalue";
    assert.equal(redactSecrets(`used ${token} here`, [token]), "used [redacted] here");
  });

  it("keeps harness flags out of both compose files and publishes no ports on runner containers", async () => {
    for (const rel of ["../compose/docker-compose.yml", "../compose/docker-compose.ha.yml"]) {
      const yml = await readFile(join(here, rel), "utf8");
      assert.doesNotMatch(yml, /CLAWQL_E2E_HARNESS\s*[:=]\s*["']?(?:1|true)/i, rel);
      assert.doesNotMatch(yml, /CLAWQL_MANAGED_AUTH_MOCK\s*[:=]\s*["']?(?:1|true)/i, rel);
      assert.doesNotMatch(yml, /CLAWQL_DESKTOP_MANAGED_FIXTURE\s*[:=]\s*["']?(?:1|true)/i, rel);
    }

    const base = await readFile(join(here, "../compose/docker-compose.yml"), "utf8");
    const ha = await readFile(join(here, "../compose/docker-compose.ha.yml"), "utf8");
    for (const svc of ["runner", "runner-member-b", "runner-member-c"]) {
      const start = base.search(new RegExp(`^  ${svc}:`, "m"));
      assert.notEqual(start, -1, `missing service ${svc}`);
      const rest = base.slice(start + 1);
      const next = rest.search(/^  [A-Za-z0-9_-]+:|^networks:|^volumes:/m);
      const block = next === -1 ? base.slice(start) : base.slice(start, start + 1 + next);
      assert.doesNotMatch(block, /^\s+ports:/m, `${svc} must not publish ports`);
      assert.doesNotMatch(block, /^\s+expose:/m, `${svc} must not expose ports`);
    }

    // Both console and gateway must run as production UID 1000:1000 and boot.sh must never chmod 0777.
    for (const [doc, svcs] of [
      [base, ["console", "gateway"]],
      [ha, ["console-2", "console-v2", "gateway-2"]],
    ]) {
      for (const svc of svcs) {
        const start = doc.search(new RegExp(`^  ${svc}:`, "m"));
        assert.notEqual(start, -1, `missing service ${svc}`);
        const rest = doc.slice(start + 1);
        const next = rest.search(/^  [A-Za-z0-9_-]+:|^networks:|^volumes:/m);
        const block = next === -1 ? doc.slice(start) : doc.slice(start, start + 1 + next);
        assert.match(block, /^\s+user:\s*["']?1000:1000["']?/m, `${svc} must run as UID 1000:1000`);
      }
    }
    const bootSh = await readFile(join(here, "../boot.sh"), "utf8");
    assert.doesNotMatch(bootSh, /chmod[^#\n]*777/, "boot.sh must not use chmod 0777");
    // The results file reports this label as the commit the images were built from.
    assert.match(bootSh, /git -C "\$\{ROOT\}" archive "\$\{BUILD_COMMIT\}"/);
    assert.match(bootSh, /--label "org\.opencontainers\.image\.revision=\$\{BUILD_COMMIT\}"/);
  });
});
