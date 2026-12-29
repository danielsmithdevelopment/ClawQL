import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readState, stateUrls } from "../../scripts/testing/postgres-state/state-store.mjs";
import { runDocumentsPolicyCli } from "./documents-policy-cli.js";

describe("self-hosted document policy command", () => {
  it("lets an operator allow cloud providers without an API key", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-doc-policy-"));
    const env = { CLAWQL_HOME: home };
    expect(
      await runDocumentsPolicyCli({
        action: "allow-cloud",
        providers: "anthropic",
        env,
      })
    ).toBe(0);
    const saved = await readState<{
      documents: string;
      allowedProviders: string[];
    }>(join(home, "Dashboard", "data-policy.json"), env);
    expect(saved.documents).toBe("cloud_allowed");
    expect(saved.allowedProviders).toEqual(["anthropic"]);
  });

  it("allows cloud providers when CLAWQL_HOME is unset", async () => {
    const userHome = await mkdtemp(join(tmpdir(), "clawql-doc-policy-default-"));
    const prevHome = process.env.HOME;
    const prevClawqlHome = process.env.CLAWQL_HOME;
    process.env.HOME = userHome;
    delete process.env.CLAWQL_HOME;
    const env = { HOME: userHome, ...stateUrls() };
    try {
      expect(
        await runDocumentsPolicyCli({
          action: "allow-cloud",
          providers: "anthropic",
          env,
        })
      ).toBe(0);
      const saved = await readState<{
        documents: string;
        allowedProviders: string[];
      }>(join(userHome, ".ClawQL", "Dashboard", "data-policy.json"), env);
      expect(saved.documents).toBe("cloud_allowed");
      expect(saved.allowedProviders).toEqual(["anthropic"]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevClawqlHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = prevClawqlHome;
    }
  });

  it("refuses the command on a hosted multi-tenant install", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-doc-policy-hosted-"));
    expect(
      await runDocumentsPolicyCli({
        action: "allow-cloud",
        providers: "anthropic",
        env: { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    ).toBe(1);
  });
});
