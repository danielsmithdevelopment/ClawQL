/**
 * Inbound webhook traffic reuses stream.changed but must not fan out to
 * existing projection/schedule subscribers. Opt in with arguments.source.
 */

import { Effect } from "effect";

export const inboundSourceLabel = (provider: string): string =>
  `inbound:${provider.trim().toLowerCase()}`;

export const isInboundEventData = (data: Record<string, unknown>): boolean => {
  if (data.untrusted === true) return true;
  const source = data.source;
  return typeof source === "string" && source.trim().toLowerCase().startsWith("inbound:");
};

/** Exact match, or `inbound:*` / `prefix:*` wildcard. */
export const filterValueMatches = (filter: string, actual: string): boolean => {
  const f = filter.trim();
  const a = actual.trim();
  if (!f) return false;
  if (f === "*") return true;
  if (f === a) return true;
  if (f.endsWith(":*")) {
    const prefix = f.slice(0, -1); // keep trailing ":"
    return a.startsWith(prefix);
  }
  return false;
};

/**
 * Inbound events are excluded unless the subscription sets `source` to the
 * inbound label (`inbound:github`) or `inbound:*`.
 */
export const subscriptionAllowsInboundEffect = (
  filters: Record<string, unknown>,
  data: Record<string, unknown>
): Effect.Effect<boolean> =>
  Effect.sync(() => {
    if (!isInboundEventData(data)) return true;
    const want = typeof filters.source === "string" ? filters.source.trim() : "";
    if (!want) return false;
    const got = typeof data.source === "string" ? data.source : "";
    return filterValueMatches(want, got);
  });

/** Org of an event: set by the host, or by an older producer inside `data`. */
export const eventTenantId = (event: {
  readonly data: Record<string, unknown>;
  readonly tenantId?: string;
}): string => {
  const { tenant_id: id, tenant } = event.data;
  return (
    event.tenantId ?? (typeof id === "string" ? id : typeof tenant === "string" ? tenant : "")
  ).trim();
};

export const servesManyOrgs = (env: NodeJS.ProcessEnv): boolean =>
  /^(1|true|yes|on)$/i.test(env.CLAWQL_MANAGED_MULTI_TENANT?.trim() ?? "");

/**
 * Audit 5.04 / W3: tenant-scoped events must match the subscriber's verified
 * claims tenant (not a self-asserted filter argument).
 */
export const tenantFilterAllowsEffect = (
  filters: Record<string, unknown>,
  data: Record<string, unknown>,
  claimsTenant?: string,
  tenantId?: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean> =>
  Effect.sync(() => {
    void filters; // tenant filters are ignored — claimsTenant is authoritative (W3).
    const eventTenant = eventTenantId({ data, tenantId });
    // With many orgs on one gateway, an event that names no org belongs to nobody we can prove.
    if (!eventTenant) return !servesManyOrgs(env);
    const bound = typeof claimsTenant === "string" ? claimsTenant.trim() : "";
    if (!bound) return false;
    return filterValueMatches(bound, eventTenant);
  });

export const matchesEventFiltersEffect = (
  filters: Record<string, unknown>,
  data: Record<string, unknown>,
  claimsTenant?: string,
  tenantId?: string
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const inboundOk = yield* subscriptionAllowsInboundEffect(filters, data);
    if (!inboundOk) return false;

    const tenantOk = yield* tenantFilterAllowsEffect(filters, data, claimsTenant, tenantId);
    if (!tenantOk) return false;

    const filterSource =
      typeof filters.source === "string" && filters.source.trim().startsWith("inbound:");
    if (!isInboundEventData(data) && filterSource) {
      // Inbound-only subscription must not receive schedule/projection changes.
      return false;
    }

    for (const [k, v] of Object.entries(filters)) {
      if (v == null || v === "") continue;
      // Tenant is enforced via claimsTenant above — ignore client-supplied tenant filters.
      if (k === "tenant_id" || k === "tenant") continue;
      if (typeof v === "string") {
        const actual = data[k];
        if (typeof actual !== "string" || !filterValueMatches(v, actual)) return false;
        continue;
      }
      if (data[k] !== v) return false;
    }
    return true;
  });
