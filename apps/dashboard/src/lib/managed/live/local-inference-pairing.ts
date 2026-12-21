/**
 * Short-lived phone pairing tokens. The QR carries a signed URL secret.
 * Tokens are single-use, org-bound, expire in two minutes, and rotate while
 * displayed. The token itself is never written to the org store.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Effect } from "effect";

import {
  loadLocalInferenceEffect,
  registeredLocalInferenceUrl,
  saveLocalInferenceEffect,
  type LocalInferencePairingRecord,
  type StoredLocalInference,
} from "@/lib/managed/live/local-inference-store";

export const LOCAL_INFERENCE_PAIRING_TTL_MS = 120_000;
export const LOCAL_INFERENCE_PAIRING_ROTATE_MS = 90_000;

export type LocalInferencePairingPayload = {
  readonly v: 1;
  readonly orgId: string;
  readonly httpsUrl: string;
  readonly nodeName: string;
  readonly controlPlane: "headscale" | "tailscale" | null;
  readonly jti: string;
  readonly exp: number;
};

function pairingSecret(env: NodeJS.ProcessEnv): string {
  const secret =
    env.CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET?.trim() ||
    env.CLAWQL_MCP_OAUTH_SIGNING_SECRET?.trim() ||
    "";
  if (secret.length < 16) {
    throw new Error(
      "Pair phone: set CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET (or CLAWQL_MCP_OAUTH_SIGNING_SECRET) before showing a QR.",
    );
  }
  return secret;
}

function b64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function signPayload(payload: LocalInferencePairingPayload, secret: string): string {
  const body = b64url(JSON.stringify(payload));
  const mac = createHmac("sha256", secret).update(body).digest();
  return `${body}.${b64url(mac)}`;
}

function verifyToken(token: string, secret: string): LocalInferencePairingPayload {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Pair phone: the pairing token is not valid.");
  }
  const expected = createHmac("sha256", secret).update(parts[0]).digest();
  const given = Buffer.from(parts[1], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new Error("Pair phone: the pairing token is not valid.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    throw new Error("Pair phone: the pairing token is not valid.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Pair phone: the pairing token is not valid.");
  }
  const row = parsed as Record<string, unknown>;
  if (row.v !== 1 || typeof row.orgId !== "string" || typeof row.httpsUrl !== "string") {
    throw new Error("Pair phone: the pairing token is not valid.");
  }
  if (typeof row.jti !== "string" || typeof row.exp !== "number") {
    throw new Error("Pair phone: the pairing token is not valid.");
  }
  return {
    v: 1,
    orgId: row.orgId,
    httpsUrl: row.httpsUrl,
    nodeName: typeof row.nodeName === "string" ? row.nodeName : "",
    controlPlane:
      row.controlPlane === "headscale" || row.controlPlane === "tailscale"
        ? row.controlPlane
        : null,
    jti: row.jti,
    exp: row.exp,
  };
}

function prunePairing(
  issued: readonly LocalInferencePairingRecord[],
  now: number,
): LocalInferencePairingRecord[] {
  return issued
    .filter((row) => Date.parse(row.expiresAt) > now - LOCAL_INFERENCE_PAIRING_TTL_MS)
    .slice(-8);
}

export const issueLocalInferencePairingEffect = (input: {
  readonly orgId: string;
  readonly consoleOrigin: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
}): Effect.Effect<
  {
    readonly url: string;
    readonly expiresAt: string;
    readonly rotateAfterMs: number;
    readonly stored: StoredLocalInference;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? Date.now();
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const httpsUrl = registeredLocalInferenceUrl(stored);
    if (!httpsUrl) {
      return yield* Effect.fail(
        new Error("Pair phone: register the node HTTPS endpoint before showing a QR."),
      );
    }
    if (stored.lastVerify?.status !== "ok") {
      return yield* Effect.fail(
        new Error(
          "Pair phone: finish the desktop endpoint check before showing a QR. Pairing a phone to a node that has not answered is refused.",
        ),
      );
    }
    const secret = pairingSecret(env);
    const jti = randomBytes(16).toString("hex");
    const exp = now + LOCAL_INFERENCE_PAIRING_TTL_MS;
    const payload: LocalInferencePairingPayload = {
      v: 1,
      orgId: input.orgId,
      httpsUrl,
      nodeName: stored.nodeName ?? new URL(httpsUrl).hostname,
      controlPlane: stored.meshControlPlane,
      jti,
      exp,
    };
    const token = signPayload(payload, secret);
    const origin = input.consoleOrigin.replace(/\/$/, "");
    const url = `${origin}/local-inference/pair?t=${encodeURIComponent(token)}`;
    const expiresAt = new Date(exp).toISOString();
    const next: StoredLocalInference = {
      ...stored,
      pairingIssued: prunePairing(
        [...stored.pairingIssued, { jti, expiresAt, usedAt: null }],
        now,
      ),
    };
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    return {
      url,
      expiresAt,
      rotateAfterMs: LOCAL_INFERENCE_PAIRING_ROTATE_MS,
      stored: saved,
    };
  });

export const consumeLocalInferencePairingEffect = (input: {
  readonly orgId: string;
  readonly token: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
}): Effect.Effect<
  {
    readonly stored: StoredLocalInference;
    readonly httpsUrl: string;
    readonly nodeName: string;
    readonly controlPlane: "headscale" | "tailscale" | null;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? Date.now();
    const secret = pairingSecret(env);
    const payload = verifyToken(input.token.trim(), secret);
    if (payload.orgId !== input.orgId) {
      return yield* Effect.fail(
        new Error("Pair phone: this pairing token belongs to a different organization."),
      );
    }
    if (payload.exp <= now) {
      return yield* Effect.fail(
        new Error("Pair phone: this pairing token expired. Scan a fresh QR from the desktop."),
      );
    }
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    const record = stored.pairingIssued.find((row) => row.jti === payload.jti);
    if (!record) {
      return yield* Effect.fail(
        new Error("Pair phone: this pairing token is unknown or was rotated out."),
      );
    }
    if (record.usedAt) {
      return yield* Effect.fail(
        new Error("Pair phone: this pairing token was already used. Scan a fresh QR."),
      );
    }
    const httpsUrl = registeredLocalInferenceUrl(stored);
    if (!httpsUrl || httpsUrl !== payload.httpsUrl) {
      return yield* Effect.fail(
        new Error("Pair phone: the registered endpoint changed. Scan a fresh QR."),
      );
    }
    const usedAt = new Date(now).toISOString();
    const next: StoredLocalInference = {
      ...stored,
      pairingIssued: stored.pairingIssued.map((row) =>
        row.jti === payload.jti ? { ...row, usedAt } : row,
      ),
    };
    const saved = yield* saveLocalInferenceEffect({ orgId: input.orgId, next, env });
    return {
      stored: saved,
      httpsUrl,
      nodeName: stored.nodeName ?? payload.nodeName,
      controlPlane: stored.meshControlPlane,
    };
  });
