import { Effect } from "effect";

import { resolvePublicGatewayUrl } from "@/lib/managed/console-origin";
import { readManagedDataSource, resolveWithFallbackEffect } from "@/lib/managed/data-source";
import { GATEWAY_BASE, GATEWAY_ENDPOINTS } from "@/lib/managed/fixtures";
import { DECISION_SITES, GATEWAY_ROUTES, MCP_CLIENTS } from "@/lib/managed/fixtures-ops";

export type ManagedGatewayBundle = {
  readonly base: string;
  readonly endpoints: typeof GATEWAY_ENDPOINTS;
  readonly routes: readonly (typeof GATEWAY_ROUTES)[number][];
  readonly sites: readonly (typeof DECISION_SITES)[number][];
  readonly mcpClients: readonly (typeof MCP_CLIENTS)[number][];
};

function liveGatewayBase(env: NodeJS.ProcessEnv): string {
  return resolvePublicGatewayUrl(env);
}

const FIXTURE_GATEWAY: ManagedGatewayBundle = {
  base: GATEWAY_BASE,
  endpoints: GATEWAY_ENDPOINTS,
  routes: [...GATEWAY_ROUTES],
  sites: [...DECISION_SITES],
  mcpClients: [...MCP_CLIENTS],
};

export const listManagedGatewayEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<ManagedGatewayBundle & { readonly source: "live" | "fixture" }> => {
  const env = input.env ?? process.env;
  const emptyLive: ManagedGatewayBundle = {
    base: liveGatewayBase(env),
    endpoints: GATEWAY_ENDPOINTS,
    routes: [],
    sites: [],
    mcpClients: [],
  };
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: FIXTURE_GATEWAY,
    empty: emptyLive,
    env,
    // Endpoints alone are not "Acme demo" — require routes/sites/clients to count as useful demo.
    isLiveUseful: (g) => g.routes.length > 0 || g.sites.length > 0 || g.mcpClients.length > 0,
    // Fixtures removed for live orgs — empty routes/sites until a gateway inventory backend exists.
    live: Effect.succeed(emptyLive),
  }).pipe(Effect.map(({ data, source }) => ({ ...data, source })));
};
