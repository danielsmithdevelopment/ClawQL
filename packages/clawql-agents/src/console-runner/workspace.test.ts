import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ensureRunnerSessionWorkspace, resolveRunnerSessionWorkspace } from "./workspace.js";

describe("runner session workspace", () => {
  it("derives the multi-tenant path and ignores a relative label", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-runner-ws-"));
    const resolved = resolveRunnerSessionWorkspace({
      orgId: "org-a",
      sessionId: "acs_demo",
      env: { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
    });
    expect(resolved).toBe(join(home, "orgs", "org-a", "Dashboard", "agent-workspaces", "acs_demo"));
  });

  it("refuses a session id that is not a single path segment", () => {
    expect(() =>
      resolveRunnerSessionWorkspace({
        orgId: "org-a",
        sessionId: "../escape",
        env: { CLAWQL_HOME: "/tmp/clawql-home", CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    ).toThrow(/single path segment/);
  });

  it("creates the derived directory and does not use a caller path", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-runner-ws-"));
    const created = ensureRunnerSessionWorkspace({
      orgId: "org-a",
      sessionId: "acs_demo",
      env: { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
    });
    expect(created).toBe(join(home, "orgs", "org-a", "Dashboard", "agent-workspaces", "acs_demo"));
    expect(existsSync(created)).toBe(true);
  });
});
