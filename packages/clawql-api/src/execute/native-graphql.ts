/**
 * Execute a native GraphQL root field via HTTP POST (spec introspection + runtime fetch).
 */

import { Effect } from "effect";
import fetch from "node-fetch";
import { isHostedGatewayMode } from "../config/hosted-gateway-mode.js";
import { customSourceFetch } from "./rest-operation.js";
import { operationAuthHeaders } from "../auth/operation-auth.js";
import {
  connectionCredentialRefusal,
  reportConnectionUpstreamStatus,
} from "../auth/auth-headers.js";
import { recordNativeGraphqlExecute } from "../spec/native-protocol-metrics.js";
import { getGraphQLSource } from "../spec/native-protocol-registry.js";
import type { Operation } from "../spec/operation-types.js";

async function executeNativeGraphQLImpl(
  op: Operation,
  args: Record<string, unknown>,
  selectionSet: string
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const meta = op.nativeGraphQL;
  if (!meta) {
    const r = { ok: false as const, error: "Internal error: missing nativeGraphQL metadata" };
    recordNativeGraphqlExecute(false);
    return r;
  }
  const src = getGraphQLSource(meta.sourceLabel);
  if (!src) {
    const r = { ok: false as const, error: `Unknown GraphQL source: ${meta.sourceLabel}` };
    recordNativeGraphqlExecute(false, meta.sourceLabel);
    return r;
  }

  if (!op.customSource) {
    const refusal = connectionCredentialRefusal(meta.sourceLabel);
    if (refusal) {
      recordNativeGraphqlExecute(false, meta.sourceLabel);
      return { ok: false, error: refusal };
    }
  }
  const auth = operationAuthHeaders(op, src.endpoint);
  if (!auth.ok) {
    recordNativeGraphqlExecute(false, meta.sourceLabel);
    return { ok: false, error: auth.reason };
  }
  const headers = {
    ...auth.headers,
    ...src.headers,
  };

  const fieldName = meta.fieldName;
  const kind = meta.operationType === "mutation" ? "mutation" : "query";
  const paramEntries = Object.entries(op.parameters);

  for (const [name, info] of paramEntries) {
    if (info.required && args[name] === undefined) {
      const r = { ok: false as const, error: `Missing required GraphQL argument: ${name}` };
      recordNativeGraphqlExecute(false, meta.sourceLabel);
      return r;
    }
  }

  const varDecls = paramEntries.map(([name, info]) => `$${name}: ${info.type}`).join(", ");
  const varPass = paramEntries.map(([name]) => `${name}: $${name}`).join(", ");
  const varSection = paramEntries.length ? `(${varDecls})` : "";
  const argsSection = paramEntries.length ? `(${varPass})` : "";

  const query = `${kind} Exec${varSection} { ${fieldName}${argsSection} { ${selectionSet} } }`;

  const variables: Record<string, unknown> = {};
  for (const [name] of paramEntries) {
    if (args[name] !== undefined) variables[name] = args[name];
  }

  const body: Record<string, unknown> = { query };
  if (Object.keys(variables).length > 0) body.variables = variables;

  const send = op.customSource && isHostedGatewayMode() ? customSourceFetch : fetch;
  const res = await send(src.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
    // The headers can hold this source's secret, so the request stays where it was sent.
    ...(op.customSource ? { redirect: "manual" as const } : {}),
  });

  if (op.customSource && res.status >= 300 && res.status < 400) {
    recordNativeGraphqlExecute(false, meta.sourceLabel);
    const answer = `The source answered with a redirect (HTTP ${res.status}), which is not followed`;
    if (kind === "query") {
      return { ok: false, error: `${answer}. Add the source again with its final address.` };
    }
    // As for REST: a failure would invite a second write, and the first may have been applied.
    return {
      ok: true,
      data: {
        outcome: "outcome_unknown",
        status: res.status,
        message: `${answer}. The write may have been applied (at-most-once).`,
      },
    };
  }
  if (!op.customSource) await reportConnectionUpstreamStatus(meta.sourceLabel, res.status);

  const json = (await res.json()) as {
    data?: unknown;
    errors?: Array<{ message?: string }>;
  };

  if (!res.ok) {
    const r = {
      ok: false as const,
      error: `GraphQL HTTP ${res.status}: ${JSON.stringify(json)}`,
    };
    recordNativeGraphqlExecute(false, meta.sourceLabel);
    return r;
  }
  if (json.errors?.length) {
    const r = {
      ok: false as const,
      error: json.errors.map((e) => e.message ?? JSON.stringify(e)).join("; "),
    };
    recordNativeGraphqlExecute(false, meta.sourceLabel);
    return r;
  }

  recordNativeGraphqlExecute(true, meta.sourceLabel);
  return { ok: true, data: json.data };
}

export function executeNativeGraphQLEffect(
  op: Operation,
  args: Record<string, unknown>,
  selectionSet: string
): Effect.Effect<{ ok: true; data: unknown } | { ok: false; error: string }, Error> {
  return Effect.tryPromise({
    try: () => executeNativeGraphQLImpl(op, args, selectionSet),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link executeNativeGraphQLEffect} for Effect callers. */
export async function executeNativeGraphQL(
  op: Operation,
  args: Record<string, unknown>,
  selectionSet: string
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  return Effect.runPromise(executeNativeGraphQLEffect(op, args, selectionSet));
}
