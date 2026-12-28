/**
 * Trusted org resolution for managed console APIs.
 * Client-supplied `orgId` (body/query) must match the session/env org or the request is rejected —
 * classic IDOR / tenant-spoof guard for live-shaped routes.
 */
import { recordCrossOrgRefusalMetric, type LaunchCrossOrgSurface } from "clawql-api";
import { Context, Data, Effect, Layer } from "effect";

import { managedOrgId } from "@/lib/managed/data-source";

export class OrgScopeError extends Data.TaggedError("OrgScopeError")<{
  readonly reason: "org_spoof" | "org_missing";
  readonly detail?: string;
}> {}

export type ResolveTrustedOrgInput = {
  /** Org bound to the authenticated session (or mock). */
  readonly sessionOrgId: string;
  /** Optional client-claimed org from body or query — rejected when it differs. */
  readonly clientOrgId?: string | null;
  /** Telemetry surface label for cross-org refusal metrics. */
  readonly surface?: LaunchCrossOrgSurface;
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * Prefer the authenticated session org (BB1). Env org is only a fallback when the
 * session has no orgId (mock/desktop fixtures). Live Supabase sessions without
 * app_metadata.org_id must fail closed via requireManagedOrgSession.
 * Fails when the client claims a different orgId than the trusted value.
 */
export const resolveTrustedOrgIdEffect = (
  input: ResolveTrustedOrgInput
): Effect.Effect<string, OrgScopeError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const fromSession = input.sessionOrgId.trim();
    const fromEnv = managedOrgId(env);
    const trusted = (fromSession || fromEnv || "").trim();
    if (!trusted) {
      return yield* Effect.fail(
        new OrgScopeError({ reason: "org_missing", detail: "No session or managed org id" })
      );
    }
    const claimed = input.clientOrgId?.trim();
    if (claimed && claimed !== trusted) {
      recordCrossOrgRefusalMetric(input.surface ?? "console");
      return yield* Effect.fail(
        new OrgScopeError({
          reason: "org_spoof",
          detail: "Client orgId does not match session org",
        })
      );
    }
    return trusted;
  });

/** True when a client-supplied org claim would be an IDOR / spoof. */
export const isOrgSpoofAttempt = (input: {
  readonly trustedOrgId: string;
  readonly clientOrgId?: string | null;
}): boolean => {
  const claimed = input.clientOrgId?.trim();
  if (!claimed) return false;
  return claimed !== input.trustedOrgId.trim();
};

/**
 * Enforce org-scope guard on client-supplied `?orgId=`, `x-clawql-org-id`, or body `orgId`.
 * Records `clawql_cross_org_refusals_total{surface}` and returns a 403 Response on mismatch.
 */
export function refuseCrossOrgRequestParam(input: {
  readonly req: Request;
  readonly trustedOrgId: string;
  readonly surface: LaunchCrossOrgSurface;
  readonly bodyOrgId?: unknown;
}): Response | null {
  const trusted = input.trustedOrgId.trim();
  if (!trusted) return null;
  const url = new URL(input.req.url);
  const candidates = [
    url.searchParams.get("orgId"),
    url.searchParams.get("org_id"),
    input.req.headers.get("x-clawql-org-id"),
    typeof input.bodyOrgId === "string" ? input.bodyOrgId : null,
  ];
  for (const raw of candidates) {
    const claimed = raw?.trim();
    if (claimed && claimed !== trusted) {
      recordCrossOrgRefusalMetric(input.surface);
      return Response.json(
        { error: "Cross-organization access refused", code: "org_mismatch" },
        { status: 403, headers: { "cache-control": "no-store" } }
      );
    }
  }
  return null;
}

export const CLAWQL_ORG_SCOPE_TAG = "clawql/ManagedOrgScope" as const;

export class ManagedOrgScopeService extends Context.Service<
  typeof CLAWQL_ORG_SCOPE_TAG,
  {
    readonly resolveTrustedOrgId: (
      input: ResolveTrustedOrgInput
    ) => Effect.Effect<string, OrgScopeError>;
  }
>()(CLAWQL_ORG_SCOPE_TAG) {}

export const ManagedOrgScopeLive = Layer.succeed(ManagedOrgScopeService, {
  resolveTrustedOrgId: resolveTrustedOrgIdEffect,
});
