/**
 * Browser enroll flow against production `/api/managed/security-keys`
 * (not the deleted `/api/e2e/webauthn` arrange surface).
 */

import { managedFetch } from "@/lib/managed/managed-fetch";

export type EnrolledKeySummary = {
  id: string;
  label: string;
  canApprove: boolean;
  enrolledAt: string;
};

async function postSecurityKeys(body: Record<string, unknown>): Promise<{
  ok: boolean;
  status: number;
  json: Record<string, unknown>;
}> {
  const res = await managedFetch("/api/managed/security-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, json };
}

export async function listManagedSecurityKeys(): Promise<EnrolledKeySummary[]> {
  const res = await managedFetch("/api/managed/security-keys", { cache: "no-store" }).catch(() => {
    throw new Error("The server did not answer.");
  });
  if (!res.ok) throw new Error(`Request failed (${res.status}).`);
  const body = (await res.json().catch(() => ({}))) as { keys?: EnrolledKeySummary[] };
  return Array.isArray(body.keys) ? body.keys : [];
}

/**
 * Register a new passkey for the signed-in approver.
 * First key: recent auth_time required. Additional keys: prove an existing passkey first.
 */
export async function enrollManagedPasskey(input: { label?: string }): Promise<EnrolledKeySummary> {
  if (typeof window === "undefined" || !window.PublicKeyCredential) {
    throw new Error("WebAuthn is not available in this browser");
  }

  const existing = await listManagedSecurityKeys();
  let gateResponse: unknown;

  if (existing.length > 0) {
    const gate = await postSecurityKeys({ action: "enroll_gate_challenge" });
    if (!gate.ok || !gate.json.options) {
      throw new Error(
        typeof gate.json.error === "string"
          ? gate.json.error
          : `Could not start enroll gate (${gate.status})`
      );
    }
    const { startAuthentication } = await import("@simplewebauthn/browser");
    gateResponse = await startAuthentication({
      optionsJSON: gate.json.options as Parameters<typeof startAuthentication>[0]["optionsJSON"],
    });
  }

  const challenge = await postSecurityKeys({
    action: "enroll_challenge",
    gateResponse,
    label: input.label,
  });
  if (!challenge.ok || !challenge.json.options) {
    throw new Error(
      typeof challenge.json.error === "string"
        ? challenge.json.error
        : `Could not start enrollment (${challenge.status})`
    );
  }

  const { startRegistration } = await import("@simplewebauthn/browser");
  const response = await startRegistration({
    optionsJSON: challenge.json.options as Parameters<typeof startRegistration>[0]["optionsJSON"],
  });

  const verified = await postSecurityKeys({
    action: "enroll_verify",
    response,
    label: input.label?.trim() || "Security key",
  });
  if (!verified.ok || !verified.json.key) {
    throw new Error(
      typeof verified.json.error === "string"
        ? verified.json.error
        : `Enrollment verification failed (${verified.status})`
    );
  }
  return verified.json.key as EnrolledKeySummary;
}

function revokeFailureMessage(json: Record<string, unknown>, fallback: string): string {
  if (typeof json.explanation === "string" && json.explanation.trim()) {
    return json.explanation.trim();
  }
  if (typeof json.error === "string" && json.error.trim()) {
    return json.error.trim();
  }
  return fallback;
}

function isTwoKeyRuleBlock(json: Record<string, unknown>): boolean {
  const err = typeof json.error === "string" ? json.error : "";
  const detail = typeof json.detail === "string" ? json.detail : "";
  return /two-key|two_key_rule/i.test(err) || detail.includes("two_key_rule");
}

/**
 * Revoke an enrolled passkey.
 * Prefers assertion with a different enrolled key; accepts fresh sign-in (5 minutes) as an alternate gate.
 * Server refuses revokes that would leave fewer than two approver keys.
 */
export async function revokeManagedPasskey(input: {
  credentialId: string;
}): Promise<{ id: string; label: string; gate: "other_passkey" | "fresh_sign_in" }> {
  const credentialId = input.credentialId.trim();
  if (!credentialId) {
    throw new Error("credentialId required");
  }

  let response: unknown;
  const challenge = await postSecurityKeys({
    action: "revoke_challenge",
    credentialId,
  });

  if (challenge.ok && challenge.json.options) {
    if (typeof window === "undefined" || !window.PublicKeyCredential) {
      throw new Error("WebAuthn is not available in this browser");
    }
    const { startAuthentication } = await import("@simplewebauthn/browser");
    response = await startAuthentication({
      optionsJSON: challenge.json.options as Parameters<
        typeof startAuthentication
      >[0]["optionsJSON"],
    });
  } else if (challenge.status === 403) {
    // Hard two-key floor — do not attempt fresh-sign-in verify.
    if (isTwoKeyRuleBlock(challenge.json)) {
      throw new Error(
        revokeFailureMessage(
          challenge.json,
          "Add a replacement key first, then remove the lost one"
        )
      );
    }
    // Fall through to revoke_verify with fresh sign-in only.
  } else if (!challenge.ok) {
    throw new Error(
      revokeFailureMessage(
        challenge.json,
        `Could not start revoke confirmation (${challenge.status})`
      )
    );
  }

  const verified = await postSecurityKeys({
    action: "revoke_verify",
    credentialId,
    response,
  });
  if (!verified.ok || !verified.json.revoked) {
    throw new Error(
      revokeFailureMessage(verified.json, `Revoke verification failed (${verified.status})`)
    );
  }
  const revoked = verified.json.revoked as { id: string; label: string };
  const gate = verified.json.gate === "fresh_sign_in" ? "fresh_sign_in" : "other_passkey";
  return { id: revoked.id, label: revoked.label, gate };
}
