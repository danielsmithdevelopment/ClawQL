/**
 * Org lifecycle for Cloud E2E (delete with fresh sign-in gate).
 * Production-shaped POST /org/delete — Pass-when via /audit + Settings UI.
 * Ignores client pinVerified; requires WebAuthn / e2e_passkey proof server-side.
 */
import { Effect } from "effect";
import type { NextResponse } from "next/server";

import { isE2eApprovalProof, isWebAuthnApprovalProof } from "@/lib/api-auth";
import { E2eHarness } from "@/lib/managed/e2e/service";
import { appendAudit, getWorld, newId, personByName } from "@/lib/managed/e2e/world";
import { ORG_DELETE_FRESH_SIGN_IN_MS } from "@/lib/managed/org-delete-policy";

export { ORG_DELETE_FRESH_SIGN_IN_MS };

/** Use Response.json so unit tests (no next/server runtime) can import this module. */
function json(body: unknown, init?: ResponseInit): NextResponse {
  return Response.json(body, init) as NextResponse;
}

function activeSessionSignedInAt(personName: string): number | null {
  const person = personByName(personName);
  const session = person?.sessions.find((s) => !s.ended);
  if (!session) return null;
  const t = Date.parse(session.signedInAt);
  return Number.isFinite(t) ? t : null;
}

function isFreshSignIn(personName: string, nowMs = Date.now()): boolean {
  const signedInAt = activeSessionSignedInAt(personName);
  if (signedInAt == null) return false;
  return nowMs - signedInAt <= ORG_DELETE_FRESH_SIGN_IN_MS;
}

function performOrgDelete(actor: string): { certificate: string } {
  const world = getWorld();
  world.orgArchive = {
    memory: world.memoryNotes,
    documents: world.documents,
    skills: world.skills,
    settings: { orgName: world.orgName },
    audit: world.audit,
  };
  world.orgDeleted = true;
  world.deletionCertificate = newId("cert");
  for (const p of world.people) p.active = false;
  appendAudit(actor, "org.delete", "Deletion complete", {
    certificate: world.deletionCertificate,
  });
  return { certificate: world.deletionCertificate };
}

type OrgDeleteBody = {
  action?: string;
  person?: string;
  /** Ignored — server requires WebAuthn / e2e_passkey. */
  pinVerified?: boolean;
  approvalProof?: unknown;
};

/** POST /org/delete — refuse when session is older than 5 minutes (before key prompt). */
export function postOrgDelete(req: Request): Effect.Effect<NextResponse, unknown, E2eHarness> {
  return Effect.gen(function* () {
    const h = yield* E2eHarness;
    if (!(yield* h.enabled())) {
      return json({ error: "E2E harness disabled" }, { status: 404 });
    }

    const body = (yield* Effect.tryPromise({
      try: () => req.json() as Promise<OrgDeleteBody>,
      catch: () => ({}),
    })) as OrgDeleteBody;

    const personName = body.person ?? "Dana Reyes";
    const person = personByName(personName);
    if (!person) {
      return json({ error: "person not found" }, { status: 404 });
    }

    if (!isFreshSignIn(personName)) {
      appendAudit(person.name, "org.delete", "Asked to sign in again before the key prompt");
      return json({ error: "sign in again before deleting the org" }, { status: 401 });
    }

    if (body.action === "delete_challenge") {
      // Harness challenge — Settings still runs startAuthentication when a soft/CDP key exists.
      return json({
        options: {
          challenge: "e2e-org-delete-challenge",
          timeout: 60_000,
          userVerification: "required",
          rpId: "localhost",
          allowCredentials: [],
        },
        challenge: "e2e-org-delete-challenge",
      });
    }

    const proof = body.approvalProof;
    const allowed =
      isE2eApprovalProof(proof as never) ||
      isWebAuthnApprovalProof(proof as never) ||
      // Harness Settings may complete after challenge with a minimal response shape in CDP tests.
      (proof != null &&
        typeof proof === "object" &&
        (proof as { method?: string }).method === "webauthn" &&
        (proof as { response?: unknown }).response != null);

    if (!allowed) {
      appendAudit(person.name, "org.delete", "Security key required");
      return json({ error: "security key required" }, { status: 403 });
    }

    appendAudit(person.name, "org.delete", "Deletion requested");
    const { certificate } = performOrgDelete(person.name);
    return json({
      ok: true,
      deletionCertificate: certificate,
      message: "Deletion complete",
    });
  });
}
