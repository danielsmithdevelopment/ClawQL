/**
 * Direct REST execution against an OpenAPI operation (same URL building as MCP `execute` fallback).
 * Exported for benchmarks comparing full REST response bodies vs GraphQL-shaped responses.
 */

import { Buffer } from "node:buffer";
import { Effect } from "effect";
import { safeSourceFetch, type SafeSourceFetchInit } from "clawql-core";
import baseFetch from "node-fetch";
import { isHostedGatewayMode } from "../config/hosted-gateway-mode.js";
import type { RequestInit as FetchRequestInit, Response } from "node-fetch";
import { operationAuthHeaders } from "../auth/operation-auth.js";
import {
  connectionCredentialRefusal,
  reportConnectionUpstreamStatus,
} from "../auth/auth-headers.js";
import { isAwsSpecLabelEffect } from "../auth/aws-auth.js";
import { maybeSignAwsRequestEffect, normalizeAwsExecuteUrlEffect } from "../auth/aws-sigv4.js";
import type { Operation } from "../spec/operation-types.js";
import { resolveApiBaseUrlForOperation, type OpenAPIDoc } from "../spec/spec-loader.js";

/**
 * When **`CLAWQL_TEST_SLACK_FETCH_STUB=1`**, `executeRestOperation` does not open a real socket.
 * Used by **`src/server.test.ts`** stdio `callTool("notify")` coverage (#136).
 *
 * **`CLAWQL_TEST_SLACK_FETCH_BODY`**: optional full JSON response text (default: minimal `ok:true` Slack shape).
 * **`CLAWQL_TEST_SLACK_FETCH_HTTP_OK=0`**: return **`res.ok === false`** (HTTP error path).
 */
function createTestSlackFetch(): typeof baseFetch {
  return (async (_url: string | URL, _init?: FetchRequestInit) => {
    const raw = process.env.CLAWQL_TEST_SLACK_FETCH_BODY?.trim();
    const text =
      raw && raw.length > 0
        ? raw
        : '{"ok":true,"channel":"C_STUB","ts":"1.0","message":{"text":"stub"}}';
    const httpOk = process.env.CLAWQL_TEST_SLACK_FETCH_HTTP_OK !== "0";
    return {
      ok: httpOk,
      status: httpOk ? 200 : 500,
      text: async () => text,
    } as Response;
  }) as typeof baseFetch;
}

/**
 * When **`CLAWQL_TEST_ONYX_FETCH_STUB=1`**, `executeRestOperation` does not open a real socket.
 * Used by **`src/server.test.ts`** stdio `callTool("knowledge_search_onyx")` coverage (#144).
 *
 * **`CLAWQL_TEST_ONYX_FETCH_BODY`**: optional full JSON response text (default: minimal search-shaped stub).
 * **`CLAWQL_TEST_ONYX_FETCH_HTTP_OK=0`**: return **`res.ok === false`** (HTTP error path).
 */
function createTestOnyxFetch(): typeof baseFetch {
  return (async (_url: string | URL, _init?: FetchRequestInit) => {
    const raw = process.env.CLAWQL_TEST_ONYX_FETCH_BODY?.trim();
    const text = raw && raw.length > 0 ? raw : '{"query":"stub","documents":[]}';
    const httpOk = process.env.CLAWQL_TEST_ONYX_FETCH_HTTP_OK !== "0";
    return {
      ok: httpOk,
      status: httpOk ? 200 : 500,
      text: async () => text,
    } as Response;
  }) as typeof baseFetch;
}

/**
 * Test stubs are resolved per request so Vitest `beforeEach` env wins over module-init order.
 * When **both** Slack and Onyx stubs are enabled (OpenBench `idp-safe-pipeline-lite`),
 * dispatch by hostname so neither stub shadows the other.
 */
/**
 * For sources that a customer or an agent added to a hosted gateway: the address is inside
 * their document, so it is checked when used and not only when the source was approved.
 */
export const customSourceFetch = ((url: string | URL, init?: FetchRequestInit) =>
  safeSourceFetch(url, {
    ...init,
    redirect: "manual",
  } as SafeSourceFetchInit)) as unknown as typeof baseFetch;

function getFetchImplForRest(): typeof baseFetch {
  const slack = process.env.CLAWQL_TEST_SLACK_FETCH_STUB === "1";
  const onyx = process.env.CLAWQL_TEST_ONYX_FETCH_STUB === "1";
  if (slack && onyx) {
    const slackFetch = createTestSlackFetch();
    const onyxFetch = createTestOnyxFetch();
    return ((url: string | URL, init?: FetchRequestInit) => {
      let host: string;
      try {
        host = new URL(String(url)).hostname.toLowerCase();
      } catch {
        host = "";
      }
      // Hostname match only (avoid substring false positives flagged by CodeQL).
      if (host === "slack.com" || host.endsWith(".slack.com")) {
        return slackFetch(url, init);
      }
      return onyxFetch(url, init);
    }) as typeof baseFetch;
  }
  if (slack) return createTestSlackFetch();
  if (onyx) return createTestOnyxFetch();
  return baseFetch;
}

/** Build JSON body: drop path/query args so `owner`/`repo` are not sent in PATCH/POST bodies. */
/** Suffixes on execute args: `file` + `fileFileName` / `fileEncoding` → metadata for multipart, not separate parts. */
const MULTIPART_FILE_META_SUFFIX = /(FileName|Filename|Encoding)$/;

export function buildRestRequestBodyFromArgs(
  op: Operation,
  args: Record<string, unknown>
): Record<string, unknown> {
  const pathTemplate = op.path?.includes("{+") ? op.path : op.flatPath;
  const exclude = new Set<string>();
  for (const m of pathTemplate.matchAll(/\{[+]?(\w+)\}/g)) {
    exclude.add(m[1]);
  }
  for (const [name, p] of Object.entries(op.parameters)) {
    if (p.location === "path" || p.location === "query") exclude.add(name);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (exclude.has(k)) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function appendMultipartValue(
  fd: FormData,
  key: string,
  v: unknown,
  all: Record<string, unknown>
): void {
  if (v === undefined || v === null) return;

  if (globalThis.Blob && v instanceof Blob) {
    const fromFile = globalThis.File && v instanceof File;
    if (fromFile) {
      fd.append(key, v);
      return;
    }
    const name =
      (typeof all[`${key}FileName`] === "string" && (all[`${key}FileName`] as string).trim()) ||
      (typeof all[`${key}Filename`] === "string" && (all[`${key}Filename`] as string).trim()) ||
      `${key}.bin`;
    fd.append(key, v, name);
    return;
  }

  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(v);
    const name =
      (typeof all[`${key}FileName`] === "string" && (all[`${key}FileName`] as string).trim()) ||
      (typeof all[`${key}Filename`] === "string" && (all[`${key}Filename`] as string).trim()) ||
      `${key}.bin`;
    // Copy into a fresh ArrayBuffer so `Blob` typing accepts the part (Node `Buffer` uses ArrayBufferLike).
    const part: BlobPart = new Uint8Array(Uint8Array.from(buf));
    fd.append(key, new Blob([part]), name);
    return;
  }

  if (typeof v === "string") {
    const enc =
      typeof all[`${key}Encoding`] === "string"
        ? String(all[`${key}Encoding`]).trim().toLowerCase()
        : "";
    if (enc === "base64") {
      const buf = Buffer.from(v, "base64");
      const name =
        (typeof all[`${key}FileName`] === "string" && (all[`${key}FileName`] as string).trim()) ||
        (typeof all[`${key}Filename`] === "string" && (all[`${key}Filename`] as string).trim()) ||
        `${key}.bin`;
      const part: BlobPart = new Uint8Array(Uint8Array.from(buf));
      fd.append(key, new Blob([part]), name);
      return;
    }
  }

  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    fd.append(key, String(v));
  } else if (typeof v === "object") {
    fd.append(key, JSON.stringify(v));
  }
}

export function renderPath(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{[+]?(\w+)\}/g, (_m, name: string) => {
    const v = args[name];
    if (v === undefined || v === null) return `{${name}}`;
    return encodeURIComponent(String(v));
  });
}

/**
 * Perform the HTTP call for `op` with `args` (path + query + JSON body for non-GET with body).
 */
/** Optional execute knobs (mandate idempotency, etc.). */
export type ExecuteRestOptions = {
  /** When set, sent as HTTP `Idempotency-Key` (Stripe-class safe replay). */
  readonly idempotencyKey?: string;
};

async function executeRestOperationImpl(
  op: Operation,
  args: Record<string, unknown>,
  openapi: OpenAPIDoc,
  options?: ExecuteRestOptions
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  // An added source's name says nothing about which provider it is.
  const providerLabel = op.customSource ? undefined : op.specLabel;
  if (!op.customSource) {
    const refusal = connectionCredentialRefusal(op.specLabel);
    if (refusal) return { ok: false, error: refusal };
  }
  let baseUrl: string;
  try {
    baseUrl = resolveApiBaseUrlForOperation(openapi, op);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  const pathTemplate = op.path?.includes("{+") ? op.path : op.flatPath;
  const path = renderPath(pathTemplate, args).replace(/^\//, "");
  const pathParamNames = new Set<string>();
  for (const m of pathTemplate.matchAll(/\{[+]?(\w+)\}/g)) {
    pathParamNames.add(m[1]);
  }

  const url = new URL(`${baseUrl.replace(/\/$/, "")}/${path}`);
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (pathParamNames.has(k)) continue;
    const p = op.parameters[k];
    if (p?.location === "path") continue;
    if (p?.location !== "query") continue;
    url.searchParams.append(k, String(v));
  }
  if (!op.customSource) {
    Effect.runSync(normalizeAwsExecuteUrlEffect(url, pathTemplate, op.specLabel));
  }
  const auth = operationAuthHeaders(op, baseUrl);
  if (!auth.ok) return { ok: false, error: auth.reason };

  const method = op.method.toUpperCase();
  const wantsBinary =
    op.requestBodyContentType === "multipart/form-data" ||
    op.requestBodyContentType === "application/octet-stream" ||
    op.requestBodyContentType === "application/pdf" ||
    op.requestBodyContentType === "application/x-www-form-urlencoded";
  const isTikaVersionGet =
    method === "GET" &&
    providerLabel === "tika" &&
    (op.path === "/version" || op.flatPath === "/version");
  const isTikaPutParse =
    providerLabel === "tika" &&
    method === "PUT" &&
    (op.path === "/tika" || op.flatPath === "/tika");
  const isNextcloudPropfind = method === "PROPFIND" && providerLabel === "nextcloud";
  const headers: Record<string, string> = {
    Accept: isTikaVersionGet
      ? "text/plain"
      : isTikaPutParse
        ? "application/json"
        : isNextcloudPropfind
          ? "application/xml"
          : wantsBinary
            ? "*/*"
            : "application/json",
    ...auth.headers,
  };
  const idempotencyKey = options?.idempotencyKey?.trim();
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  if (isNextcloudPropfind) {
    headers.Depth =
      typeof args.depth === "string" && args.depth.trim() ? String(args.depth).trim() : "1";
  }
  const init: FetchRequestInit = { method, headers };
  if (method !== "GET" && method !== "HEAD" && method !== "PROPFIND" && op.requestBody) {
    const ct = op.requestBodyContentType?.toLowerCase();
    if (ct === "multipart/form-data" && typeof FormData !== "undefined") {
      const fd = new FormData();
      const bodyObj = buildRestRequestBodyFromArgs(op, args);
      for (const [k, v] of Object.entries(bodyObj)) {
        if (v === undefined || v === null) continue;
        if (MULTIPART_FILE_META_SUFFIX.test(k)) continue;
        appendMultipartValue(fd, k, v, args);
      }
      init.body = fd as never;
    } else if (ct === "application/x-www-form-urlencoded") {
      const bodyObj = buildRestRequestBodyFromArgs(op, args);
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(bodyObj)) {
        if (v === undefined || v === null) continue;
        sp.set(k, String(v));
      }
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = sp.toString();
    } else if (ct === "application/octet-stream") {
      const raw = args.body;
      const enc =
        typeof args.bodyEncoding === "string" ? String(args.bodyEncoding).trim().toLowerCase() : "";
      if (Buffer.isBuffer(raw)) {
        init.body = raw as never;
      } else if (raw instanceof Uint8Array) {
        init.body = Buffer.from(raw) as never;
      } else if (typeof raw === "string") {
        if (enc === "base64") {
          init.body = Buffer.from(raw, "base64") as never;
        } else {
          init.body = Buffer.from(raw, "utf8") as never;
        }
      } else {
        return {
          ok: false,
          error:
            'application/octet-stream requires execute args.body as string, Buffer, or Uint8Array (optional args.bodyEncoding: "base64" for PDF/binary)',
        };
      }
      const bodyCt =
        typeof args.bodyContentType === "string" && args.bodyContentType.trim()
          ? String(args.bodyContentType).trim()
          : "application/octet-stream";
      headers["Content-Type"] = bodyCt;
    } else {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(buildRestRequestBodyFromArgs(op, args));
    }
  }

  try {
    const signAws = maybeSignAwsRequestEffect(
      url,
      pathTemplate,
      {
        method,
        headers,
        body:
          init.body === undefined
            ? undefined
            : typeof init.body === "string"
              ? init.body
              : Buffer.isBuffer(init.body)
                ? init.body
                : init.body instanceof Uint8Array
                  ? Buffer.from(init.body)
                  : undefined,
      },
      openapi,
      op.specLabel
    );
    const awsSigned = op.customSource ? undefined : await Effect.runPromise(signAws);
    if (awsSigned) {
      Object.assign(headers, awsSigned.headers);
      init.headers = headers;
      if (awsSigned.body !== undefined) {
        init.body = awsSigned.body as never;
      }
    } else if (
      !op.customSource &&
      (Effect.runSync(isAwsSpecLabelEffect(op.specLabel ?? "")) ||
        Effect.runSync(
          isAwsSpecLabelEffect(process.env.CLAWQL_PROVIDER?.trim().toLowerCase() ?? "")
        ))
    ) {
      return {
        ok: false,
        error:
          "AWS execute requires SigV4 credentials. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (or CLAWQL_AWS_* aliases). Optional: AWS_SESSION_TOKEN, AWS_REGION.",
      };
    }

    // Audit 2.10 / R4: manual redirects — never replay a write cross-origin;
    // 303 and POST→301/302 become GET; only 307/308 keep method+body.
    const fetchImpl =
      op.customSource && isHostedGatewayMode() ? customSourceFetch : getFetchImplForRest();
    const credentialHeaderNames = new Set([
      "authorization",
      "cookie",
      "x-api-key",
      "x-api_key",
      "x-auth-key",
      "x-n8n-api-key",
      "proxy-authorization",
    ]);
    // Custom header names from CLAWQL_PROVIDER_AUTH_JSON are also credentials.
    try {
      const rawMap = process.env.CLAWQL_PROVIDER_AUTH_JSON?.trim();
      if (rawMap) {
        const parsed = JSON.parse(rawMap) as Record<string, unknown>;
        for (const v of Object.values(parsed)) {
          if (v && typeof v === "object" && !Array.isArray(v)) {
            for (const name of Object.keys(v as Record<string, unknown>)) {
              credentialHeaderNames.add(name.toLowerCase());
            }
          }
        }
      }
    } catch {
      /* ignore malformed map — auth-headers already logs */
    }
    init.redirect = "manual";
    const originalMethod = String(init.method ?? "GET").toUpperCase();
    const isWrite =
      originalMethod !== "GET" && originalMethod !== "HEAD" && originalMethod !== "OPTIONS";
    // Credentials are dropped on a cross-origin redirect, so only the first
    // origin's answer says anything about them.
    const requestOrigin = url.origin;
    let res = await fetchImpl(url.toString(), init);
    let hops = 0;
    while (hops < 5 && res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.("location");
      if (!location) break;
      hops += 1;
      const status = res.status;
      const nextUrl = new URL(location, url);
      const sameOrigin = nextUrl.protocol === url.protocol && nextUrl.host === url.host;
      if (!sameOrigin && isWrite) {
        // S5: the write may already have been applied; do not report a plain
        // failure (that invites a retry and a second write).
        return {
          ok: true,
          data: {
            outcome: "outcome_unknown",
            status,
            location: nextUrl.href,
            message:
              `Upstream returned HTTP ${status} with a cross-origin Location after ${originalMethod}; ` +
              "the write may have been applied; refusing to follow (at-most-once).",
          },
        };
      }
      if (!sameOrigin) {
        for (const name of Object.keys(headers)) {
          if (credentialHeaderNames.has(name.toLowerCase())) {
            delete headers[name];
          }
        }
        init.headers = headers;
      }
      // RFC 7231 / browser behavior: 303 always GET; 301/302 on POST → GET.
      // 307/308 preserve method and body (same-origin only for writes, above).
      if (status === 303 || ((status === 301 || status === 302) && originalMethod === "POST")) {
        init.method = "GET";
        delete (init as { body?: unknown }).body;
      } else if (status !== 307 && status !== 308 && isWrite) {
        // Other 3xx on writes: do not silently replay the body.
        init.method = "GET";
        delete (init as { body?: unknown }).body;
      }
      url.href = nextUrl.href;
      res = await fetchImpl(url.toString(), init);
    }
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, error: `REST HTTP ${res.status}: redirect limit exceeded` };
    }
    if (url.origin === requestOrigin && providerLabel) {
      await reportConnectionUpstreamStatus(providerLabel, res.status);
    }
    // Optional chaining: unit-test fetch stubs often omit Headers.
    const contentType = res.headers?.get?.("content-type") ?? "";
    const binary =
      Boolean(contentType) &&
      (/application\/pdf/i.test(contentType) ||
        /application\/octet-stream/i.test(contentType) ||
        /image\//i.test(contentType));

    if (binary && typeof res.arrayBuffer === "function") {
      const buf = Buffer.from(await res.arrayBuffer());
      if (!res.ok) {
        return {
          ok: false,
          error: `REST HTTP ${res.status}: binary ${contentType || "body"} (${buf.byteLength} bytes)`,
        };
      }
      // Base64 wrapper so IDP hops can chain PDF bytes (Stirling / Gotenberg / Nextcloud).
      return {
        ok: true,
        data: {
          contentType: contentType || "application/octet-stream",
          encoding: "base64",
          data: buf.toString("base64"),
          byteLength: buf.byteLength,
        },
      };
    }

    const text = await res.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // keep text payload
    }
    if (!res.ok) {
      return {
        ok: false,
        error: `REST HTTP ${res.status}: ${typeof payload === "string" ? payload : JSON.stringify(payload)}`,
      };
    }
    return { ok: true, data: payload };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function executeRestOperationEffect(
  op: Operation,
  args: Record<string, unknown>,
  openapi: OpenAPIDoc,
  options?: ExecuteRestOptions
): Effect.Effect<{ ok: true; data: unknown } | { ok: false; error: string }, Error> {
  return Effect.tryPromise({
    try: () => executeRestOperationImpl(op, args, openapi, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link executeRestOperationEffect} for Effect callers. */
export async function executeRestOperation(
  op: Operation,
  args: Record<string, unknown>,
  openapi: OpenAPIDoc,
  options?: ExecuteRestOptions
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  return Effect.runPromise(executeRestOperationEffect(op, args, openapi, options));
}
