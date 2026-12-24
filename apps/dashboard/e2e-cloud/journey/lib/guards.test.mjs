import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertHarnessOff, harnessFlagsSet, redactSecrets } from "./guards.mjs";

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
});
