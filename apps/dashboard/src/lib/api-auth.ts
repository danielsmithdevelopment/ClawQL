/**
 * Dashboard API authentication (audit 8.01 / 8.02).
 * Managed + agent routes require a verified Supabase JWT (or explicit non-prod / desktop fixture).
 * Desktop mode requires a per-launch API token and a loopback Host.
 *
 * AA4: The desktop token lives in the Next.js process env. An agent shell running as the
 * same OS user can read it — same class as gateway Z4. Structural answer: sandboxed agent
 * shells, or approve from a separate device/session.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  bindOrgMemberUserId,
  getOrg,
  isReadOnlyWriteAllowed,
  loadOrgBillingAccess,
  memberHasNoStableUserId,
} from "clawql-payments";
import { Effect } from "effect";

import { isDesktopMode } from "@/lib/desktop-mode";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { managedOrgId } from "@/lib/managed/data-source";
import { isDeletedOrg } from "@/lib/managed/deleted-org";
import { assertConsoleDeviceSessionNotRevokedEffect } from "@/lib/managed/live/console-sessions";
import { isProdManagedConsole } from "@/lib/managed/prod-harness-refuse";
import { resolveManagedOrgActor } from "@/lib/managed/org-actor";
import {
  activeOrgMember,
  sessionRoleFromOrgMember,
  sessionRoleWithoutOrgRecord,
} from "@/lib/managed/org-role";
import {
  type ManagedSession,
  ManagedSessionError,
  resolveManagedSessionEffect,
} from "@/lib/managed/session";

/** Prefer Response over NextResponse so unit tests do not need the Next package. */
function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

export const DESKTOP_TOKEN_COOKIE = "clawql-desktop-api-token";
export const DESKTOP_TOKEN_HEADER = "x-clawql-desktop-token";

function envTruthy(v: string | undefined): boolean {
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t === "1" || t === "true" || t === "yes" || t === "on";
}

export function extractAccessToken(req: Request): string | null {
  const auth = req.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const t = auth.slice(7).trim();
    if (t && !isLikelyDesktopToken(t)) return t;
  }
  const cookie = req.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    const v = rest.join("=");
    if (k === "sb-access-token" || k === "clawql-supabase-access-token") {
      return decodeURIComponent(v || "") || null;
    }
  }
  return null;
}

function isLikelyDesktopToken(value: string): boolean {
  const expected = process.env.CLAWQL_DESKTOP_API_TOKEN?.trim();
  return Boolean(expected && value === expected);
}

export function extractDesktopToken(req: Request): string | null {
  const hdr = req.headers.get(DESKTOP_TOKEN_HEADER)?.trim();
  if (hdr) return hdr;
  const auth = req.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim() || null;
  }
  const cookie = req.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === DESKTOP_TOKEN_COOKIE) {
      return decodeURIComponent(rest.join("=") || "") || null;
    }
  }
  return null;
}

/** Host allowlist — blocks DNS-rebinding to the loopback dashboard (audit 8.02). */
export function assertApiHostAllowed(req: Request): Response | null {
  const host = (req.headers.get("host") ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  const hostname = host.replace(/:\d+$/, "");
  const allowed = new Set(
    (process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS ?? "127.0.0.1,localhost")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const extra = process.env.CLAWQL_DASHBOARD_PUBLIC_HOST?.trim().toLowerCase();
  if (extra) allowed.add(extra.replace(/:\d+$/, ""));

  if (!hostname || !allowed.has(hostname)) {
    return jsonResponse({ error: "Forbidden host", host: hostname || null }, { status: 403 });
  }
  return null;
}

export function assertDesktopApiToken(req: Request): Response | null {
  if (!isDesktopMode()) return null;
  const expected = process.env.CLAWQL_DESKTOP_API_TOKEN?.trim();
  if (!expected) {
    return jsonResponse(
      { error: "Desktop API token is not configured (CLAWQL_DESKTOP_API_TOKEN)" },
      { status: 503 }
    );
  }
  const got = extractDesktopToken(req) ?? "";
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return jsonResponse({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}

export function mintDesktopApiToken(): string {
  return randomBytes(32).toString("base64url");
}

export type ApiSessionResult =
  { ok: true; session: ManagedSession } | { ok: false; response: Response };

const DESKTOP_LOCAL_SESSION: ManagedSession = {
  mode: "mock",
  userId: "desktop-local",
  email: "desktop@local",
  displayName: "Desktop",
  role: "Org admin",
  initials: "DT",
  orgId: "org_desktop_local",
  orgName: "Desktop",
  planLabel: "Desktop",
};

/**
 * Require an authenticated managed console session for /api/managed and /api/agent.
 * Cloud production never returns the mock fixture (audit 8.01).
 * Plain desktop (token-authenticated) gets a local session without Acme cloud fixtures.
 */
export async function requireManagedApiSession(req: Request): Promise<ApiSessionResult> {
  const hostDenied = assertApiHostAllowed(req);
  if (hostDenied) return { ok: false, response: hostDenied };

  if (isDesktopMode()) {
    const desk = assertDesktopApiToken(req);
    if (desk) return { ok: false, response: desk };
  }

  const accessToken = extractAccessToken(req);
  const env = process.env;
  const isProd = env.NODE_ENV === "production";
  // V1: production managed never enables mock / e2e-passkey, even if harness flags are set.
  const prodManaged = isProdManagedConsole(env);
  const e2e = !prodManaged && env.CLAWQL_E2E_HARNESS === "1";
  const desktopFixture =
    !prodManaged && isDesktopMode() && envTruthy(env.CLAWQL_DESKTOP_MANAGED_FIXTURE);

  const exit = await Effect.runPromiseExit(
    resolveManagedSessionEffect({
      accessToken,
      env: {
        ...env,
        ...(isProd && !e2e && !desktopFixture ? { CLAWQL_MANAGED_AUTH_MOCK: "0" } : {}),
      },
    })
  );

  if (exit._tag === "Failure") {
    if (isDesktopMode()) {
      return { ok: true, session: DESKTOP_LOCAL_SESSION };
    }
    const failure = firstEffectFailureError(exit.cause);
    if (accessToken && failure instanceof ManagedSessionError && !failure.tokenRefused) {
      // Not the caller's fault: signing in again would not help while it is down.
      return {
        ok: false,
        response: jsonResponse(
          { error: "The sign-in service is not answering. Try again in a moment." },
          { status: 503 }
        ),
      };
    }
    return {
      ok: false,
      response: jsonResponse({ error: "Authentication required" }, { status: 401 }),
    };
  }

  const session = exit.value;
  if (isProd && !e2e && !desktopFixture && session.mode === "mock") {
    return {
      ok: false,
      response: jsonResponse({ error: "Mock session refused in production" }, { status: 401 }),
    };
  }

  return { ok: true, session };
}

/**
 * TEAM-14: JWT / app_metadata.org_id can outlive member removal. When the org
 * store has a record, require an **active** membership for session.userId, and put that
 * member's role on the returned session. Callers must use the returned session: the one
 * passed in still carries the role from the sign-in token.
 * Missing org store → allow (fixture / pre-provision paths), never as admin when hosted.
 */
export async function assertActiveOrgMembership(
  session: ManagedSession,
  env: NodeJS.ProcessEnv = process.env
): Promise<ApiSessionResult> {
  const orgId = session.orgId?.trim();
  if (!orgId) return { ok: true, session };

  let org;
  try {
    org = await getOrg(orgId, env);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(
      `[managed-auth] Org membership lookup failed for org ${orgId}: ${detail.slice(0, 160)}`
    );
    return {
      ok: false,
      response: jsonResponse(
        { error: "Organization membership check unavailable" },
        { status: 503 }
      ),
    };
  }

  if (!org) {
    // A token outlives its org. The billing check below would refuse it as "no plan".
    if (await isDeletedOrg(orgId, env)) {
      return {
        ok: false,
        response: jsonResponse(
          { error: "This organization was deleted.", code: "org_deleted" },
          { status: 410 }
        ),
      };
    }
    return {
      ok: true,
      session: { ...session, role: sessionRoleWithoutOrgRecord(session.role, env) },
    };
  }

  const actor = await resolveManagedOrgActor(session, env);
  const aliasMatch = org.members.some(
    (m) => m.status === "active" && actor.aliases.includes(m.memberTenantId)
  );
  if (!aliasMatch && actor.lookupFailed) {
    return {
      ok: false,
      response: jsonResponse(
        { error: "Organization membership check unavailable" },
        { status: 503 }
      ),
    };
  }
  if (!aliasMatch) {
    const sessionEmail = session.email.trim().toLowerCase();
    const unbound = org.members.filter(
      (m) =>
        m.status === "active" &&
        sessionEmail &&
        (m.email || "").trim().toLowerCase() === sessionEmail &&
        memberHasNoStableUserId(org.orgId, m.email, m.memberTenantId)
    );
    if (actor.emailVerified && unbound.length === 1 && unbound[0]) {
      try {
        await bindOrgMemberUserId(
          {
            orgId: org.orgId,
            fromMemberTenantId: unbound[0].memberTenantId,
            toMemberTenantId: actor.stableId,
          },
          env
        );
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `[managed-auth] Could not bind member user id for org ${orgId}: ${detail.slice(0, 160)}`
        );
      }
    }
  }

  const refreshed = aliasMatch ? org : ((await getOrg(orgId, env)) ?? org);
  const member = activeOrgMember(refreshed, actor.aliases);
  if (!member) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error:
            "Organization membership required — this account is not an active member of the organization",
        },
        { status: 401 }
      ),
    };
  }
  return {
    ok: true,
    session: { ...session, role: sessionRoleFromOrgMember(member, session.role) },
  };
}

/**
 * Session for rendering a page. A page never refuses (the API does). A person the org no
 * longer lists gets a session without an org; while the record cannot be read they are
 * shown the page as a plain member.
 */
export async function managedPageSession(session: ManagedSession): Promise<ManagedSession> {
  if (session.mode !== "supabase" || !session.orgId.trim()) return session;
  const membership = await assertActiveOrgMembership(session);
  if (membership.ok) return membership.session;
  return membership.response.status === 401
    ? { ...session, role: "Member", orgId: "", orgName: "" }
    : { ...session, role: "Member" };
}

/**
 * Managed APIs that touch org data (BB1 / CC1 / TEAM-14): require a real org membership.
 * Supabase users without app_metadata.org_id get 403 (not auto-joined to the deploy org).
 * When CLAWQL_MANAGED_ORG_ID is set (single-tenant / shared Supabase), session org must match.
 * After those checks, verify the user is still an **active** member in the org store
 * so a removed member’s lingering token cannot keep calling managed APIs.
 */
export async function requireManagedOrgSession(req: Request): Promise<ApiSessionResult> {
  const auth = await requireManagedApiSession(req);
  if (!auth.ok) return auth;
  if (!sessionHasOrg(auth.session)) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error:
            "Organization membership required — ask an admin to set app_metadata.org_id (public sign-up alone is not enough)",
        },
        { status: 403 }
      ),
    };
  }
  if (!sessionMatchesDeployOrg(auth.session)) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error:
            "Organization mismatch — this deployment is bound to a different org (set app_metadata.org_id to match CLAWQL_MANAGED_ORG_ID)",
        },
        { status: 403 }
      ),
    };
  }
  const membership = await assertActiveOrgMembership(auth.session);
  if (!membership.ok) return membership;

  // Profile end-session / end-others: ended device or revoked Supabase session_id → 401.
  const revoked = await Effect.runPromiseExit(
    assertConsoleDeviceSessionNotRevokedEffect({ session: auth.session, req })
  );
  if (revoked._tag === "Failure") {
    return {
      ok: false,
      response: jsonResponse(
        { error: "Authentication required", reason: "session_ended" },
        { status: 401 }
      ),
    };
  }

  const method = req.method.toUpperCase();
  const mutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  if (auth.session.orgId) {
    const access = await loadOrgBillingAccess(auth.session.orgId);
    if (access.refused || (mutating && access.readOnly)) {
      const path = new URL(req.url).pathname;
      let action: string | undefined;
      let decision: string | undefined;
      try {
        const cloned = req.clone();
        const body = (await cloned.json().catch(() => ({}))) as {
          action?: string;
          decision?: string;
        };
        action = body.action;
        decision = body.decision;
      } catch {
        action = undefined;
      }
      if (!isReadOnlyWriteAllowed({ path, action, decision })) {
        return {
          ok: false,
          response: jsonResponse(
            {
              error:
                access.reason ??
                (access.refused
                  ? "Organization has no plan"
                  : "Organization is read-only until payment is recovered"),
              code: access.refused ? "billing_no_plan" : "billing_unpaid",
              export: "/org/export",
            },
            { status: 402 }
          ),
        };
      }
    }
  }

  return membership;
}

/** Admin-only managed surfaces: keys, team, settings, billing (BB1). */
export async function requireManagedAdminSession(req: Request): Promise<ApiSessionResult> {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth;
  if (!sessionIsAdmin(auth.session)) {
    return {
      ok: false,
      response: jsonResponse({ error: "Org admin role required" }, { status: 403 }),
    };
  }
  return auth;
}

/** Desktop-only routes: host + per-launch token (audit 8.02). */
export function requireDesktopApiAuth(req: Request): Response | null {
  return assertApiHostAllowed(req) ?? assertDesktopApiToken(req);
}

export type ApprovalProofInput =
  | string
  | {
      readonly method?: string;
      readonly response?: unknown;
      readonly attestation?: string;
      readonly signature?: string;
      readonly credentialId?: string;
    }
  | null
  | undefined;

/**
 * Shape check only — cryptographic WebAuthn verify runs in the review route via
 * `verifyApproveAssertionEffect`. Arbitrary attestation / signature strings are rejected (AA2).
 */
export function isWebAuthnApprovalProof(
  proof: ApprovalProofInput
): proof is { readonly method: "webauthn"; readonly response: unknown } {
  if (proof == null || typeof proof !== "object") return false;
  if (proof.method !== "webauthn") return false;
  return proof.response != null && typeof proof.response === "object";
}

/** E2E harness only — never accepted in production builds (V1 / audit 8.01). */
export function isE2eApprovalProof(proof: ApprovalProofInput): boolean {
  if (process.env.NODE_ENV === "production") return false;
  if (process.env.CLAWQL_E2E_HARNESS !== "1") return false;
  if (typeof proof === "string") return proof.trim() === "e2e-passkey";
  if (proof && typeof proof === "object" && proof.method === "e2e_passkey") return true;
  return false;
}

export function sessionHasOrg(session: ManagedSession): boolean {
  return Boolean(session.orgId?.trim());
}

/** CC1: when the deploy binds CLAWQL_MANAGED_ORG_ID, session org must match. */
export function sessionMatchesDeployOrg(
  session: ManagedSession,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const deployOrg = managedOrgId(env);
  if (!deployOrg) return true;
  return session.orgId.trim() === deployOrg;
}

export function sessionIsAdmin(session: ManagedSession): boolean {
  return /^(org\s*)?(admin|owner)$/i.test(session.role.trim()) || /admin|owner/i.test(session.role);
}

export function sessionIsOrgMember(session: ManagedSession): boolean {
  return sessionHasOrg(session);
}

export function sessionCanApprove(session: ManagedSession): boolean {
  return sessionHasOrg(session) && /admin|owner|approver|operator/i.test(session.role);
}

export function maskSecretValue(value: string): string {
  const t = value.trim();
  if (!t) return "";
  if (t.length <= 4) return "••••";
  return `${"•".repeat(Math.min(12, t.length - 4))}${t.slice(-4)}`;
}

export function maskProviderValues(values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    out[k] = typeof v === "string" && v.trim() ? maskSecretValue(v) : "";
  }
  return out;
}
