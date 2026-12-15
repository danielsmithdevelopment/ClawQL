/**
 * CSRF / request-shape guards for managed `/api/auth/*` POST handlers.
 * Require JSON Content-Type and an Origin that matches the console host allowlist
 * (blocks cross-site text/plain login CSRF that still parses via req.json()).
 */

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

function hostnameFromHost(hostHeader: string | null | undefined): string {
  const host = (hostHeader ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  return host.replace(/:\d+$/, "");
}

/** Hostnames allowed for the dashboard console (same allowlist as API Host checks). */
export function dashboardAllowedHostnames(
  env: NodeJS.ProcessEnv = process.env
): ReadonlySet<string> {
  const allowed = new Set(
    (env.CLAWQL_DASHBOARD_ALLOWED_HOSTS ?? "127.0.0.1,localhost")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const extra = env.CLAWQL_DASHBOARD_PUBLIC_HOST?.trim().toLowerCase();
  if (extra) allowed.add(extra.replace(/:\d+$/, ""));
  return allowed;
}

export function isJsonContentType(contentType: string | null | undefined): boolean {
  const ct = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return ct === "application/json";
}

/** True when Origin hostname is on the console allowlist. */
export function isAllowedConsoleOrigin(
  originHeader: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = (originHeader ?? "").trim();
  if (!raw) return false;
  try {
    const originUrl = new URL(raw);
    const host = originUrl.hostname.toLowerCase();
    return Boolean(host && dashboardAllowedHostnames(env).has(host));
  } catch {
    return false;
  }
}

export function isMutatingHttpMethod(method: string | null | undefined): boolean {
  const m = (method ?? "").toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";
}

/**
 * Origin check for cookie-authenticated mutating `/api/managed/*` requests.
 * SameSite=Lax does not stop docs.clawql.com (same-site sibling). Bearer /
 * desktop-token callers are not CSRF-vulnerable the same way and may omit Origin.
 */
export function assertManagedMutatingOrigin(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): Response | null {
  if (!isMutatingHttpMethod(req.method)) return null;

  const auth = req.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ") && auth.length > 8) return null;
  if (req.headers.get("x-clawql-desktop-token")?.trim()) return null;

  if (!isAllowedConsoleOrigin(req.headers.get("origin"), env)) {
    return jsonResponse({ error: "Forbidden origin" }, { status: 403 });
  }
  return null;
}

/**
 * Reject POSTs that are not JSON from an allowlisted Origin.
 * Call before reading the body.
 */
export function assertAuthPostCsrf(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): Response | null {
  if (req.method.toUpperCase() !== "POST") return null;

  if (!isJsonContentType(req.headers.get("content-type"))) {
    return jsonResponse({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  if (!isAllowedConsoleOrigin(req.headers.get("origin"), env)) {
    return jsonResponse({ error: "Forbidden origin" }, { status: 403 });
  }

  // Defense in depth: Host must also be allowlisted (middleware usually already checked).
  const host = hostnameFromHost(req.headers.get("host"));
  if (!host || !dashboardAllowedHostnames(env).has(host)) {
    return jsonResponse({ error: "Forbidden host" }, { status: 403 });
  }

  return null;
}
