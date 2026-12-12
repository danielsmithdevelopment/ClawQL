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
  const res = await managedFetch("/api/managed/security-keys", { cache: "no-store" });
  if (!res.ok) return [];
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
