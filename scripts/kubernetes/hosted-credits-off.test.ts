/**
 * Person-to-person credits and agent compensation stay off on the hosted service, also when
 * someone switches them on. This runs the code with the settings that the chart really renders.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { createInMemoryPluginHostServices, type ClawQLPluginRegistrationApi } from "clawql-core";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import {
  assertCompensationEnabled,
  isCompensationEnabled,
} from "../../packages/clawql-payments/src/compensation/config.js";
import {
  assertCreditsP2pEnabled,
  isCreditsP2pEnabled,
  isManagedHosting,
} from "../../packages/clawql-payments/src/credits/config.js";
import { createPaymentsToolsPlugin } from "../../packages/clawql-payments/src/plugin/payments-tools-plugin.js";

const CHART = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../manifests/charts/clawql-mcp"
);
const SWITCHED_ON = {
  CLAWQL_CREDITS_ENABLED: "1",
  CLAWQL_CREDITS_P2P_ENABLED: "1",
  CLAWQL_COMPENSATION_ENABLED: "1",
  CLAWQL_COMPENSATION_DIRECT: "1",
  CLAWQL_PAYMENTS_MCP_TOOLS: "1",
};

type Deployment = {
  kind: string;
  metadata: { name: string };
  spec: { template: { spec: { containers: { env?: { name: string; value?: string }[] }[] } } };
};

const list = (key: string, env: Record<string, string>) => [
  "--set-json",
  `${key}=${JSON.stringify(Object.entries(env).map(([name, value]) => ({ name, value })))}`,
];

function render(...args: string[]) {
  const values = ["values-managed-production", "ci/values-dashboard-managed", "values-lint"];
  return spawnSync(
    "helm",
    [
      "template",
      "test",
      CHART,
      ...values.flatMap((file) => ["-f", join(CHART, `${file}.yaml`)]),
      "--set",
      "kyverno.imageSignaturePolicy.enabled=false",
      ...args,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
}

function envOf(rendered: string, name: string): Record<string, string> {
  const deployment = parseAllDocuments(rendered)
    .map((doc) => doc.toJS() as Deployment | null)
    .find((doc) => doc?.kind === "Deployment" && doc.metadata.name === name);
  const env = deployment!.spec.template.spec.containers[0]!.env ?? [];
  return Object.fromEntries(env.map((entry) => [entry.name, entry.value ?? "from a Secret"]));
}

const MOVES_MONEY = /^payments_credits_transfer_|^agent_compensation_/;

function toolsFor(env: Record<string, string>): string[] {
  const names: string[] = [];
  const registrationApi: ClawQLPluginRegistrationApi = {
    registerMcpTool: (tool) => Effect.sync(() => void names.push(tool.name)),
  };
  const plugin = createPaymentsToolsPlugin(env);
  Effect.runSync(
    plugin
      .install({ registrationApi, pluginId: plugin.id })
      .pipe(Effect.provide(createInMemoryPluginHostServices().layer))
  );
  return names;
}

const hasHelm = spawnSync("helm", ["version"]).status === 0;

describe.skipIf(!hasHelm && !process.env.CI)("the managed production chart", () => {
  it("keeps person-to-person credits and agent compensation off on both pods", () => {
    const result = render(
      ...list("extraEnv", SWITCHED_ON),
      ...list("dashboard.extraEnv", SWITCHED_ON)
    );
    expect(result.status, result.stderr).toBe(0);

    for (const name of ["clawql-mcp-http", "clawql-mcp-http-dashboard"]) {
      const env = envOf(result.stdout, name);
      // Without this the rest proves nothing.
      expect(env, name).toMatchObject(SWITCHED_ON);

      expect(Effect.runSync(isManagedHosting(env)), name).toBe(true);
      expect(Effect.runSync(isCreditsP2pEnabled(env)), name).toBe(false);
      expect(() => assertCreditsP2pEnabled(env)).toThrow(/managed hosting/);
      expect(isCompensationEnabled(env), name).toBe(false);
      expect(() => assertCompensationEnabled(env)).toThrow(/managed hosting/);

      const tools = toolsFor(env);
      expect(tools.length, name).toBeGreaterThan(0);
      expect(tools.filter((tool) => MOVES_MONEY.test(tool))).toEqual([]);
    }
  });

  it("would offer both features with the same settings when self-hosted", () => {
    expect(Effect.runSync(isCreditsP2pEnabled(SWITCHED_ON))).toBe(true);
    expect(isCompensationEnabled(SWITCHED_ON)).toBe(true);
    expect(toolsFor(SWITCHED_ON).some((tool) => MOVES_MONEY.test(tool))).toBe(true);
  });

  it("does not let extra settings turn the hosted mode off", () => {
    for (const setting of ["CLAWQL_MANAGED_MULTI_TENANT", "CLAWQL_HOSTED_BILLING"]) {
      for (const key of ["extraEnv", "extraEnvAppend", "dashboard.extraEnv"]) {
        const result = render(...list(key, { [setting]: "0" }));
        expect([key, setting, result.status]).toEqual([key, setting, 1]);
        expect(result.stderr).toContain("refuses");
      }
    }
  });
});
