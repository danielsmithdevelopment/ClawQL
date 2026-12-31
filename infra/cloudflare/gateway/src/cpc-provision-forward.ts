/**
 * Ask Node to make the organization for a finished Checkout Session.
 */

import { sha256Hex } from "./auth.js";
import type { GatewayEnv } from "./env.js";

/** Below Stripe's own webhook timeout, so Stripe gets an answer it can retry on. */
export const CPC_FORWARD_TIMEOUT_MS = 8_000;

export type CpcProvisionForwardResult =
  | { forwarded: false; reason: string }
  | { forwarded: true; ok: true; status: number }
  /** `status` 0 means no answer: a timeout or a network error. */
  | { forwarded: true; ok: false; status: number; reason: string };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Same rule Node uses to decide that a checkout should make an organization. */
export function checkoutAsksForOrg(metadata: Record<string, string>): boolean {
  const flag = text(metadata.clawql_provision_org);
  return (
    flag === "1" ||
    flag === "true" ||
    Boolean(
      text(metadata.clawql_org_name) || text(metadata.org_name) || text(metadata.clawql_org_id)
    )
  );
}

/**
 * Give the checkout a fixed organization id. Node otherwise picks a random one, so two
 * calls that overlap (a retry while the first is still running) would each make an
 * organization. With a fixed id the second one is refused, and the next retry finds the first.
 */
export async function withFixedOrgId(
  session: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const metadata = (session.metadata ?? {}) as Record<string, string>;
  const id = text(session.id);
  if (!id || !checkoutAsksForOrg(metadata) || text(metadata.clawql_org_id)) return session;
  const orgId = `org_${(await sha256Hex(`stripe-checkout:${id}`)).slice(0, 32)}`;
  return { ...session, metadata: { ...metadata, clawql_org_id: orgId } };
}

/** Keep the reason for an operator, without any key that might be in it. */
export function safeReason(value: unknown): string {
  return String(value ?? "")
    .replace(/\b(cqk?|sk|rk|pk|whsec)_[A-Za-z0-9_-]+/g, "$1_[removed]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [removed]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[removed]")
    .slice(0, 300);
}

/**
 * POST the Checkout Session to Node `/payments/provision-org-from-checkout`.
 * Node's success reply contains a new API key, so it is never returned, stored or logged.
 */
export async function forwardCheckoutSessionToCpc(
  env: GatewayEnv,
  session: Record<string, unknown>,
  options: { correlationId?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<CpcProvisionForwardResult> {
  const url = env.CLAWQL_CPC_PROVISION_URL?.trim();
  if (!url) {
    return { forwarded: false, reason: "CLAWQL_CPC_PROVISION_URL unset" };
  }
  const token = env.CLAWQL_CPC_PROVISION_TOKEN?.trim();
  if (!token) {
    return { forwarded: false, reason: "CLAWQL_CPC_PROVISION_TOKEN unset" };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? CPC_FORWARD_TIMEOUT_MS;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        session: await withFixedOrgId(session),
        correlationId: options.correlationId,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      await res.body?.cancel();
      return { forwarded: true, ok: true, status: res.status };
    }
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    return {
      forwarded: true,
      ok: false,
      status: res.status,
      reason: safeReason(typeof body.error === "string" ? body.error : "no error message"),
    };
  } catch (cause) {
    const name = cause instanceof Error ? cause.name : "";
    return {
      forwarded: true,
      ok: false,
      status: 0,
      reason:
        name === "TimeoutError" || name === "AbortError"
          ? `no answer within ${timeoutMs} ms`
          : safeReason(cause instanceof Error ? cause.message : cause),
    };
  }
}
