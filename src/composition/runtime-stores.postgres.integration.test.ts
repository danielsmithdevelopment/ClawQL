/**
 * Stores a hosted gateway writes while running, that used to bypass Postgres:
 * the agent and gateway registries and the inference tier, adapter, and pipeline
 * settings. Two servers with separate disks must keep each other's writes.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  AgentInstanceRegistryService,
  agentInstanceRegistryLiveLayer,
} from "../../packages/clawql-agents/src/registry/agent-instance-registry-service.js";
import {
  loadTierMapOverrides,
  registerModelToTier,
} from "../../packages/clawql-inference/src/finetune/tier-registry.js";
import {
  buildPipelineConfig,
  loadPipelineConfig,
  recordPipelineRun,
  savePipelineConfig,
} from "../../packages/clawql-inference/src/pipeline/config.js";
import {
  loadDomainAdapterMap,
  promoteDomainAdapter,
  rollbackDomainAdapter,
} from "../../packages/clawql-inference/src/training/registry.js";
import {
  GatewayRegistryService,
  gatewayRegistryLiveLayer,
} from "../../packages/clawql-network/src/registry/gateway-registry-service.js";

const dbUrl = stateDatabaseUrl();
const deadUrl = "postgres://clawql_state_app:x@127.0.0.1:1/clawql_state";

describe.skipIf(!dbUrl)("stores a hosted gateway writes at run time, on Postgres", () => {
  let homes: string[] = [];
  let envs: NodeJS.ProcessEnv[] = [];
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(() => acquireStatePostgresTestLock(), 90_000);
  afterAll(() => releaseStatePostgresTestLock());
  beforeEach(async () => {
    savedEnv = { ...process.env };
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    process.env.CLAWQL_STATE_HOME = "runtime-stores-cluster";
    homes = await Promise.all([1, 2].map(() => mkdtemp(join(tmpdir(), "clawql-runtime-stores-"))));
    envs = homes.map((home) => ({ ...process.env, CLAWQL_HOME: home }));
  });
  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await resetStatePostgresPoolForTests();
    await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })));
  });

  const agents = <A>(
    home: string,
    use: (r: AgentInstanceRegistryService["Service"]) => Effect.Effect<A>
  ) =>
    Effect.runPromise(
      AgentInstanceRegistryService.pipe(
        Effect.andThen(use),
        Effect.provide(agentInstanceRegistryLiveLayer(home))
      )
    );
  const gateways = <A>(
    home: string,
    use: (r: GatewayRegistryService["Service"]) => Effect.Effect<A>
  ) =>
    Effect.runPromise(
      GatewayRegistryService.pipe(
        Effect.andThen(use),
        Effect.provide(gatewayRegistryLiveLayer(home))
      )
    );

  it("keeps every registration from two servers and writes no file", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `n${i}`);
    await Promise.all(
      names.flatMap((name, i) => [
        agents(homes[i % 2]!, (registry) =>
          registry.registerAgentInstance({
            agentId: name,
            agentType: "hermes",
            parentGatewayId: "gw",
            orgId: "org-a",
          })
        ),
        gateways(homes[i % 2]!, (registry) =>
          registry.registerGateway({
            gatewayId: name,
            orgId: "org-a",
            kind: "central",
            meshIdentity: name,
          })
        ),
      ])
    );
    for (const home of homes) {
      const listed = await agents(home, (registry) => registry.listAgentInstances("org-a"));
      expect(listed.map((agent) => agent.agentId)).toEqual(names);
      const peers = await gateways(home, (registry) => registry.listMeshPeers("org-a"));
      expect(peers.map((peer) => peer.gatewayId)).toEqual(names);
      expect(await agents(home, (registry) => registry.listAgentInstances("org-b"))).toEqual([]);
      expect(await readdir(home)).toEqual([]);
    }
  });

  it("does not show an empty registry or default tiers when the database is down", async () => {
    process.env.CLAWQL_STATE_DATABASE_URL = deadUrl;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = deadUrl;
    await expect(
      agents(homes[0]!, (registry) => registry.listAgentInstances("org-a"))
    ).rejects.toThrow(/state database unavailable/);
    await expect(
      gateways(homes[0]!, (registry) => registry.listMeshPeers("org-a"))
    ).rejects.toThrow(/state database unavailable/);
    const env = { ...process.env, CLAWQL_HOME: homes[0] };
    await expect(loadTierMapOverrides(env)).rejects.toThrow(/state database unavailable/);
    await expect(loadDomainAdapterMap(env)).rejects.toThrow(/state database unavailable/);
    await expect(loadPipelineConfig(env)).rejects.toThrow(/state database unavailable/);
  });

  it("shares tiers, adapters, and pipeline settings between two servers", async () => {
    const [a, b] = envs as [NodeJS.ProcessEnv, NodeJS.ProcessEnv];
    await Promise.all([
      registerModelToTier("frugal", "small", a),
      registerModelToTier("standard", "medium", b),
      registerModelToTier("frontier", "large", a),
    ]);
    expect(await loadTierMapOverrides(b)).toEqual({
      frugal: "small",
      standard: "medium",
      frontier: "large",
    });

    const adapter = (path: string) => ({ path }) as never;
    await Promise.all([
      promoteDomainAdapter({ domain: "legal", version: "1", adapter: adapter("legal-1"), env: a }),
      promoteDomainAdapter({ domain: "tax", version: "1", adapter: adapter("tax-1"), env: b }),
    ]);
    await promoteDomainAdapter({
      domain: "legal",
      version: "2",
      adapter: adapter("legal-2"),
      env: b,
    });
    const rolledBack = await rollbackDomainAdapter("legal", { env: a });
    expect(rolledBack.rolledBack).toBe(true);
    expect(await loadDomainAdapterMap(b)).toMatchObject({
      frugal: { adapters: { legal: { path: "legal-1" }, tax: { path: "tax-1" } } },
    });

    // An operator turns the pipeline off while the other server is finishing a run.
    await savePipelineConfig(buildPipelineConfig({ enabled: true }), a);
    await savePipelineConfig(buildPipelineConfig({ enabled: false }), b);
    await recordPipelineRun(
      { lastRunAt: "2026-01-01T00:00:00.000Z", lastRunStatus: "ok", lastRunDetail: "done" },
      a
    );
    expect(await loadPipelineConfig(b)).toMatchObject({ enabled: false, lastRunStatus: "ok" });
    for (const home of homes) expect(await readdir(home)).toEqual([]);
  });
});
