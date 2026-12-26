import { Effect } from "effect";
import { NextResponse } from "next/server";

import {
  requireManagedOrgSession,
  sessionCanApprove,
} from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import {
  accessTokenAuthTimeSec,
  issueEnrollChallengeEffect,
  issueEnrollGateChallengeEffect,
  issueRevokeChallengeEffect,
  listApproveCredentialsEffect,
  originFromRequest,
  refuseHostedPasskeyHost,
  rpIdFromRequest,
  verifyAndRevokeCredentialEffect,
  verifyEnrollResponseEffect,
  warnIfPasskeyEnrollNotifyUnset,
} from "@/lib/managed/approve-webauthn";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  warnIfPasskeyEnrollNotifyUnset();
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const keys = await Effect.runPromise(
    listApproveCredentialsEffect(auth.session.userId, process.env, auth.session.orgId),
  );
  return NextResponse.json({
    keys: keys.map((k) => ({
      id: k.credentialId,
      label: k.label ?? "Passkey",
      canApprove: k.canApprove,
      enrolledAt: k.enrolledAt,
    })),
    wording:
      "Passkeys (WebAuthn). Without a FIDO attestation allowlist these are not claimed device-bound.",
  });
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "security-keys",
    userId: session.userId,
  });
  if (limited) return limited;

  if (!sessionCanApprove(session)) {
    return NextResponse.json(
      { error: "Approver role required to manage passkeys" },
      { status: 403 },
    );
  }

  try {
    const body = (await req.json().catch(() => ({}))) as {
      action?:
        | "enroll_gate_challenge"
        | "enroll_challenge"
        | "enroll_verify"
        | "revoke_challenge"
        | "revoke_verify";
      response?: unknown;
      gateResponse?: unknown;
      label?: string;
      credentialId?: string;
    };

    const refusedHost = refuseHostedPasskeyHost(req);
    if (refusedHost) return refusedHost;
    const rpId = rpIdFromRequest(req);
    const origin = originFromRequest(req);

    if (body.action === "enroll_gate_challenge") {
      const exit = await Effect.runPromiseExit(
        issueEnrollGateChallengeEffect({
          userId: session.userId,
          rpId,
          orgId: session.orgId,
        }),
      );
      if (exit._tag === "Failure") {
        return NextResponse.json(
          {
            error:
              "Could not issue enroll gate challenge — enroll a first passkey after a fresh sign-in if you have none yet",
          },
          { status: 403 },
        );
      }
      return NextResponse.json({ options: exit.value.options, challenge: exit.value.challenge });
    }

    if (body.action === "enroll_challenge") {
      const exit = await Effect.runPromiseExit(
        issueEnrollChallengeEffect({
          userId: session.userId,
          userName: session.email,
          displayName: session.displayName,
          rpId,
          origin,
          gateResponse: body.gateResponse,
          authTimeSec:
            accessTokenAuthTimeSec(session.accessToken) ??
            (session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined),
          orgId: session.orgId,
        }),
      );
      if (exit._tag === "Failure") {
        const detail = effectExitFailureMessage(exit, "");
        const msg = detail.includes("recent_sign_in")
          ? "Sign in again before enrolling your first passkey"
          : detail.includes("existing_passkey")
            ? "Prove an enrolled passkey first (enroll_gate_challenge)"
            : "Could not issue enroll challenge";
        return NextResponse.json({ error: msg, detail: detail || undefined }, { status: 403 });
      }
      return NextResponse.json({
        options: exit.value.options,
        challenge: exit.value.challenge,
        firstKey: exit.value.firstKey,
      });
    }

    if (body.action === "enroll_verify") {
      if (!body.response) {
        return NextResponse.json({ error: "response required" }, { status: 400 });
      }
      const exit = await Effect.runPromiseExit(
        verifyEnrollResponseEffect({
          userId: session.userId,
          email: session.email,
          orgId: session.orgId,
          response: body.response,
          rpId,
          origin,
          label: body.label,
        }),
      );
      if (exit._tag === "Failure") {
        return NextResponse.json({ error: "Enroll verification failed" }, { status: 403 });
      }
      return NextResponse.json({
        ok: true,
        key: {
          id: exit.value.credentialId,
          label: exit.value.label,
          canApprove: exit.value.canApprove,
          enrolledAt: exit.value.enrolledAt,
        },
      });
    }

    if (body.action === "revoke_challenge") {
      const credentialId = body.credentialId?.trim();
      if (!credentialId) {
        return NextResponse.json({ error: "credentialId required" }, { status: 400 });
      }
      const exit = await Effect.runPromiseExit(
        issueRevokeChallengeEffect({
          userId: session.userId,
          credentialId,
          rpId,
          orgId: session.orgId,
        }),
      );
      if (exit._tag === "Failure") {
        const detail = effectExitFailureMessage(exit, "");
        if (detail.includes("two_key_rule")) {
          return NextResponse.json(
            {
              error: "Blocked — two-key rule",
              explanation: "Add a replacement key first, then remove the lost one",
              detail: detail || undefined,
            },
            { status: 403 },
          );
        }
        if (detail.includes("credential_not_found")) {
          return NextResponse.json({ error: "Security key not found" }, { status: 404 });
        }
        return NextResponse.json(
          {
            error: detail.includes("no_other_passkey")
              ? "Prove a different enrolled passkey, or sign in again and revoke with fresh sign-in"
              : "Could not issue revoke challenge",
            detail: detail || undefined,
          },
          { status: 403 },
        );
      }
      return NextResponse.json({
        options: exit.value.options,
        challenge: exit.value.challenge,
        freshSignInAccepted: exit.value.freshSignInAccepted,
      });
    }

    if (body.action === "revoke_verify") {
      const credentialId = body.credentialId?.trim();
      if (!credentialId) {
        return NextResponse.json({ error: "credentialId required" }, { status: 400 });
      }
      const exit = await Effect.runPromiseExit(
        verifyAndRevokeCredentialEffect({
          userId: session.userId,
          email: session.email,
          orgId: session.orgId,
          credentialId,
          response: body.response,
          rpId,
          origin,
          authTimeSec:
            accessTokenAuthTimeSec(session.accessToken) ??
            (session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined),
        }),
      );
      if (exit._tag === "Failure") {
        const detail = effectExitFailureMessage(exit, "");
        if (detail.includes("two_key_rule")) {
          return NextResponse.json(
            {
              error: "Blocked — two-key rule",
              explanation: "Add a replacement key first, then remove the lost one",
              detail: detail || undefined,
            },
            { status: 403 },
          );
        }
        if (detail.includes("credential_not_found")) {
          return NextResponse.json({ error: "Security key not found" }, { status: 404 });
        }
        if (detail.includes("recent_sign_in") || detail.includes("other_passkey_required")) {
          return NextResponse.json(
            {
              error:
                "Confirm with a different passkey, or sign in again before removing this key",
              detail: detail || undefined,
            },
            { status: 403 },
          );
        }
        return NextResponse.json(
          { error: "Revoke verification failed", detail: detail || undefined },
          { status: 403 },
        );
      }
      return NextResponse.json({
        ok: true,
        revoked: {
          id: exit.value.revoked.credentialId,
          label: exit.value.revoked.label ?? "Passkey",
        },
        gate: exit.value.gate,
      });
    }

    return NextResponse.json(
      {
        error:
          "action must be enroll_gate_challenge, enroll_challenge, enroll_verify, revoke_challenge, or revoke_verify",
      },
      { status: 400 },
    );
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/api/managed/security-keys",
      method: "POST",
      orgId: session.orgId,
    });
    return NextResponse.json({ error: "Passkey request failed" }, { status: 500 });
  }
}
