/**
 * Dual-mode helpers for production-shaped console routes that historically
 * lived only behind CLAWQL_E2E_HARNESS.
 *
 * - Harness on → e2e witness handlers (Cloud E2E / Playwright).
 * - Harness off + CLAWQL_MANAGED_GATEWAY_URL → proxy to the real gateway.
 * - Otherwise → explicit 404 (not a silent failure).
 *
 * Uses `Response` (not `next/server`) so unit tests do not need the Next package.
 * Harness dispatch imports witness handlers lazily to keep this module testable.
 */
import { Effect } from "effect";

import type { E2eHarness } from "@/lib/managed/e2e/service";
import { e2eEnabled } from "@/lib/managed/e2e/world";

/** Request headers forwarded to the managed gateway (case-insensitive match). */
export const GATEWAY_PROXY_REQUEST_HEADER_ALLOWLIST = [
  "authorization",
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
  "stripe-signature",
] as const;

/** Upstream response headers passed back to the client (case-insensitive match). */
export const GATEWAY_PROXY_RESPONSE_HEADER_ALLOWLIST = [
  "content-type",
  "mcp-session-id",
  "www-authenticate",
  "retry-after",
] as const;

export function pickAllowlistedHeaders(from: Headers, allowlist: readonly string[]): Headers {
  const out = new Headers();
  for (const name of allowlist) {
    const value = from.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

export function managedGatewayBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw =
    env.CLAWQL_MANAGED_GATEWAY_URL?.trim() ||
    env.CLAWQL_GATEWAY_URL?.trim() ||
    env.NEXT_PUBLIC_CLAWQL_GATEWAY_URL?.trim();
  if (!raw) return undefined;
  return raw.replace(/\/$/, "");
}

export async function proxyToManagedGateway(
  req: Request,
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Response> {
  const base = managedGatewayBaseUrl(env);
  if (!base) {
    return Response.json(
      {
        error: "Gateway route not available on the console host",
        hint: "Set CLAWQL_MANAGED_GATEWAY_URL to proxy, or call the org gateway directly with an API key",
      },
      { status: 404 }
    );
  }

  const url = new URL(req.url);
  const target = `${base}${path.startsWith("/") ? path : `/${path}`}${url.search}`;
  // Forward only the allowlisted client headers — never Cookie, X-Forwarded-*, etc.
  const headers = pickAllowlistedHeaders(req.headers, GATEWAY_PROXY_REQUEST_HEADER_ALLOWLIST);

  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });
    const outHeaders = pickAllowlistedHeaders(
      upstream.headers,
      GATEWAY_PROXY_RESPONSE_HEADER_ALLOWLIST
    );
    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (cause) {
    return Response.json(
      {
        error: "Gateway proxy failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 502 }
    );
  }
}

/** Harness witness when enabled; otherwise proxy (or 404). */
export async function runHarnessOrGatewayProxy(
  req: Request,
  harnessHandler: (req: Request) => Effect.Effect<Response, unknown, E2eHarness>,
  gatewayPath: string
): Promise<Response> {
  if (e2eEnabled()) {
    const { runWitnessHandler } = await import("@/lib/managed/e2e/handlers/service");
    return runWitnessHandler(harnessHandler as never, req);
  }
  return proxyToManagedGateway(req, gatewayPath);
}

/** Harness witness when enabled; otherwise run a production live handler. */
export async function runHarnessOrLive(
  req: Request,
  harnessHandler: (req: Request) => Effect.Effect<Response, unknown, E2eHarness>,
  live: (req: Request) => Promise<Response>
): Promise<Response> {
  if (e2eEnabled()) {
    const { runWitnessHandler } = await import("@/lib/managed/e2e/handlers/service");
    return runWitnessHandler(harnessHandler as never, req);
  }
  return live(req);
}
