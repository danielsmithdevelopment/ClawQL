/**
 * Short-lived phone pairing tokens. The QR carries a signed URL secret.
 * Tokens are single-use, org-bound, expire in two minutes, and rotate while
 * displayed. The token itself is never written to the org store.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Effect } from "effect";

import {
  registeredLocalInferenceUrl,
  updateLocalInferenceEffect,
  type LocalInferencePairingRecord,
  type StoredLocalInference,
} from "@/lib/managed/live/local-inference-store";
import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";

export const LOCAL_INFERENCE_PAIRING_TTL_MS = 120_000;
export const LOCAL_INFERENCE_PAIRING_ROTATE_MS = 90_000;

export type LocalInferencePairingChannel = "qr" | "link";

export type LocalInferencePairingPayload = {
  readonly v: 1;
  readonly orgId: string;
  readonly httpsUrl: string;
  readonly nodeName: string;
  readonly controlPlane: "headscale" | "tailscale" | null;
  readonly channel: LocalInferencePairingChannel;
  readonly jti: string;
  readonly exp: number;
};

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

export function resolvePairingConsoleOrigin(
  requested: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured =
    env.CLAWQL_PUBLIC_APP_ORIGIN?.trim().replace(/\/$/, "") ||
    (env.CLAWQL_MANAGED_MULTI_TENANT?.trim() === "1"
      ? env.CLAWQL_CONSOLE_ORIGIN?.trim().replace(/\/$/, "")
      : undefined);
  const raw = (configured || requested).replace(/\/$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Pair phone: console origin is not a valid URL.");
  }
  if (!isLoopbackHost(url.hostname) && url.protocol !== "https:") {
    url.protocol = "https:";
  }
  return url.origin;
}

function pairingSecret(env: NodeJS.ProcessEnv): string {
  const dedicated = env.CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET?.trim() || "";
  // Hosted mode always has CLAWQL_MCP_OAUTH_SIGNING_SECRET for Agent Chat turn
  // tokens. Phone pairing needs its own secret there.
  if (Effect.runSync(isManagedMultiTenantModeEffect(env))) {
    if (dedicated.length < 16) {
      throw new Error("Pair phone: set CLAWQL_LOCAL_INFERENCE_PAIRING_SECRET before showing a QR.");
    }
    return dedicated;
  }
  const secret = dedicated || env.CLAWQL_MCP_OAUTH_SIGNING_SECRET?.trim() || "";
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
    channel: row.channel === "link" ? "link" : "qr",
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

function currentPairingIntent(
  issued: readonly LocalInferencePairingRecord[],
  now: number,
): LocalInferencePairingRecord | null {
  for (let i = issued.length - 1; i >= 0; i -= 1) {
    const row = issued[i];
    if (!row || row.usedAt) continue;
    if (Date.parse(row.expiresAt) <= now) continue;
    return row;
  }
  return null;
}

function intentHasJti(row: LocalInferencePairingRecord, jti: string): boolean {
  return row.qrJti === jti || row.linkJti === jti;
}

export const issueLocalInferencePairingEffect = (input: {
  readonly orgId: string;
  readonly consoleOrigin: string;
  readonly channel?: LocalInferencePairingChannel;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
}): Effect.Effect<
  {
    readonly url: string;
    readonly expiresAt: string;
    readonly rotateAfterMs: number;
    readonly channel: LocalInferencePairingChannel;
    readonly stored: StoredLocalInference;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? Date.now();
    const secret = pairingSecret(env);
    const channel: LocalInferencePairingChannel = input.channel === "link" ? "link" : "qr";
    const origin = resolvePairingConsoleOrigin(input.consoleOrigin, env);
    let url = "";
    let expiresAt = "";
    const saved = yield* updateLocalInferenceEffect({
      orgId: input.orgId,
      env,
      change: (stored) => {
        const httpsUrl = registeredLocalInferenceUrl(stored);
        if (!httpsUrl) {
          throw new Error("Pair phone: register the node HTTPS endpoint before showing a QR.");
        }
        if (stored.lastVerify?.status !== "ok") {
          throw new Error(
            "Pair phone: finish the desktop endpoint check before showing a QR. Pairing a phone to a node that has not answered is refused.",
          );
        }
        const open = currentPairingIntent(stored.pairingIssued, now);
        if (channel === "link" && !open) {
          throw new Error("Pair phone: show the QR before revealing the pairing link.");
        }
        const jti = randomBytes(16).toString("hex");
        const intentId = open?.intentId ?? randomBytes(16).toString("hex");
        const exp = open ? Date.parse(open.expiresAt) : now + LOCAL_INFERENCE_PAIRING_TTL_MS;
        expiresAt = new Date(exp).toISOString();
        const payload: LocalInferencePairingPayload = {
          v: 1,
          orgId: input.orgId,
          httpsUrl,
          nodeName: stored.nodeName ?? new URL(httpsUrl).hostname,
          controlPlane: stored.meshControlPlane,
          channel,
          jti,
          exp,
        };
        const token = signPayload(payload, secret);
        url = `${origin}/local-inference/pair?t=${encodeURIComponent(token)}`;
        const rotated: LocalInferencePairingRecord = open
          ? {
              ...open,
              qrJti: channel === "qr" ? jti : open.qrJti,
              linkJti: channel === "link" ? jti : open.linkJti,
            }
          : {
              intentId,
              qrJti: channel === "qr" ? jti : null,
              linkJti: channel === "link" ? jti : null,
              expiresAt,
              usedAt: null,
            };
        const withoutOpen = open
          ? stored.pairingIssued.filter((row) => row.intentId !== open.intentId)
          : stored.pairingIssued;
        return {
          ...stored,
          pairingIssued: prunePairing([...withoutOpen, rotated], now),
        };
      },
    });
    return {
      url,
      expiresAt,
      rotateAfterMs: LOCAL_INFERENCE_PAIRING_ROTATE_MS,
      channel,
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
    readonly meshLoginServer: string | null;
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
    let httpsUrl = "";
    const saved = yield* updateLocalInferenceEffect({
      orgId: input.orgId,
      env,
      change: (stored) => {
        const record = stored.pairingIssued.find((row) => intentHasJti(row, payload.jti));
        if (!record) {
          throw new Error("Pair phone: this pairing token is unknown or was rotated out.");
        }
        if (record.usedAt) {
          throw new Error("Pair phone: this pairing token was already used. Scan a fresh QR.");
        }
        const registered = registeredLocalInferenceUrl(stored);
        if (!registered || registered !== payload.httpsUrl) {
          throw new Error("Pair phone: the registered endpoint changed. Scan a fresh QR.");
        }
        httpsUrl = registered;
        const usedAt = new Date(now).toISOString();
        return {
          ...stored,
          pairingIssued: stored.pairingIssued.map((row) =>
            row.intentId === record.intentId ? { ...row, usedAt } : row,
          ),
        };
      },
    });
    return {
      stored: saved,
      httpsUrl,
      nodeName: saved.nodeName ?? payload.nodeName,
      controlPlane: saved.meshControlPlane,
      meshLoginServer: saved.meshLoginServer,
    };
  });
