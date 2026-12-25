import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
    const saved = JSON.parse(
      await readFile(join(home, "Dashboard", "data-policy.json"), "utf8")
    ) as {
      documents: string;
      allowedProviders: string[];
    };
    expect(saved.documents).toBe("cloud_allowed");
    expect(saved.allowedProviders).toEqual(["anthropic"]);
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
