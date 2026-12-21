/**
 * Pin inference CORS to an exact ClawQL origin. Never emit `*`.
 * Unconfigured origin: omit CORS headers (same-origin and non-browser clients).
 */

import { Effect } from "effect";
import type { NextFunction, Request, Response } from "express";

export const INFERENCE_CORS_ORIGIN_ENV = "CLAWQL_INFERENCE_CORS_ORIGIN";
export const PUBLIC_APP_ORIGIN_ENV = "CLAWQL_PUBLIC_APP_ORIGIN";

export const INFERENCE_CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
export const INFERENCE_CORS_ALLOW_HEADERS = "Content-Type, Accept, Authorization, X-Requested-With";

export class InferenceCorsOriginError extends Error {
  override readonly name = "InferenceCorsOriginError";

  constructor(message: string) {
    super(message);
    this.name = "InferenceCorsOriginError";
  }
}

function rawConfiguredOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const pinned = env[INFERENCE_CORS_ORIGIN_ENV]?.trim();
  if (pinned) return pinned;
  const fallback = env[PUBLIC_APP_ORIGIN_ENV]?.trim();
  return fallback || undefined;
}

/**
 * Normalize and validate a configured CORS origin.
 * Refuses `*`, paths, and any value that is not an exact origin.
 */
export function parseInferenceCorsOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new InferenceCorsOriginError("Inference CORS origin is empty");
  }
  if (trimmed === "*" || trimmed.includes("*")) {
    throw new InferenceCorsOriginError(
      "Inference CORS origin must be an exact ClawQL origin; Access-Control-Allow-Origin: * is refused"
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new InferenceCorsOriginError(
      `Inference CORS origin must be an exact origin (got ${JSON.stringify(trimmed)})`
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InferenceCorsOriginError(
      `Inference CORS origin must use http or https (got ${JSON.stringify(trimmed)})`
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new InferenceCorsOriginError(
      `Inference CORS origin must be an exact origin without credentials, query, or hash (got ${JSON.stringify(trimmed)})`
    );
  }
  if (url.pathname && url.pathname !== "/") {
    throw new InferenceCorsOriginError(
      `Inference CORS origin must not include a path (got ${JSON.stringify(trimmed)})`
    );
  }
  return url.origin;
}

export function resolveInferenceCorsOriginEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string | undefined, InferenceCorsOriginError> {
  return Effect.try({
    try: () => {
      const raw = rawConfiguredOrigin(env);
      if (!raw) return undefined;
      return parseInferenceCorsOrigin(raw);
    },
    catch: (cause) =>
      cause instanceof InferenceCorsOriginError
        ? cause
        : new InferenceCorsOriginError(cause instanceof Error ? cause.message : String(cause)),
  });
}

/** Sync façade for Express / other packages that resolve the pinned origin. */
export function resolveInferenceCorsOrigin(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  return Effect.runSync(resolveInferenceCorsOriginEffect(env));
}

export type CreateInferenceCorsMiddlewareOptions = {
  env?: NodeJS.ProcessEnv;
};

function requestOrigin(req: Request): string | undefined {
  const raw = req.headers.origin;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/**
 * Apply pinned CORS headers. Echoes the configured origin only when the
 * request Origin matches. Never writes `*`.
 */
export function createInferenceCorsMiddleware(options: CreateInferenceCorsMiddlewareOptions = {}) {
  const env = options.env ?? process.env;
  const pinned = resolveInferenceCorsOrigin(env);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!pinned) {
      next();
      return;
    }

    const incoming = requestOrigin(req);
    const matched = incoming === pinned;
    if (matched) {
      res.setHeader("Access-Control-Allow-Origin", pinned);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", INFERENCE_CORS_ALLOW_METHODS);
      res.setHeader("Access-Control-Allow-Headers", INFERENCE_CORS_ALLOW_HEADERS);
      res.setHeader("Access-Control-Max-Age", "86400");
    }

    if (req.method === "OPTIONS") {
      res.status(matched ? 204 : 403).end();
      return;
    }
    next();
  };
}
