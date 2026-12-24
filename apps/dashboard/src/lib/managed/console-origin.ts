import { PRODUCT_CLOUD_ORIGIN } from "clawql-core/product-identity";

import { isHostedMultiTenant } from "@/lib/managed/hosted-mode";

function stripSlash(value: string): string {
  return value.replace(/\/$/, "");
}

function configuredConsoleOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.CLAWQL_CONSOLE_ORIGIN?.trim();
  return raw ? stripSlash(raw) : undefined;
}

/**
 * Public console origin. Hosted mode requires `CLAWQL_CONSOLE_ORIGIN`.
 * Other installs fall back to the product cloud origin.
 */
export function resolveConsoleOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = configuredConsoleOrigin(env);
  if (configured) return configured;
  if (isHostedMultiTenant(env)) {
    throw new Error("CLAWQL_CONSOLE_ORIGIN is required when CLAWQL_MANAGED_MULTI_TENANT=1");
  }
  return PRODUCT_CLOUD_ORIGIN;
}

export function resolvePublicAppOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.CLAWQL_PUBLIC_APP_ORIGIN?.trim() || env.NEXT_PUBLIC_CLAWQL_APP_ORIGIN?.trim();
  if (fromEnv) return stripSlash(fromEnv);
  if (isHostedMultiTenant(env)) return resolveConsoleOrigin(env);
  return PRODUCT_CLOUD_ORIGIN;
}

export function resolvePublicGatewayUrl(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv =
    env.NEXT_PUBLIC_CLAWQL_GATEWAY_URL?.trim() ||
    env.CLAWQL_PUBLIC_GATEWAY_URL?.trim() ||
    env.CLAWQL_GATEWAY_PUBLIC_URL?.trim() ||
    env.CLAWQL_MANAGED_GATEWAY_URL?.trim();
  if (fromEnv) return stripSlash(fromEnv);
  if (isHostedMultiTenant(env)) return resolveConsoleOrigin(env);
  return PRODUCT_CLOUD_ORIGIN;
}

function originFromSettingOrRequest(
  env: NodeJS.ProcessEnv,
  requestOrigin: string | undefined
): string {
  const configured = configuredConsoleOrigin(env);
  if (configured) return configured;
  if (isHostedMultiTenant(env)) {
    throw new Error("CLAWQL_CONSOLE_ORIGIN is required when CLAWQL_MANAGED_MULTI_TENANT=1");
  }
  const fromRequest = requestOrigin?.trim();
  if (fromRequest) return stripSlash(fromRequest);
  return PRODUCT_CLOUD_ORIGIN;
}

/** Invite accept links. Never use a forged request origin when the setting is present. */
export function inviteLinkOrigin(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly requestOrigin?: string }
): string {
  return originFromSettingOrRequest(env, opts?.requestOrigin);
}

/** Password-reset links. Prefer `CLAWQL_CONSOLE_ORIGIN` over the request URL. */
export function resetLinkOrigin(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly requestOrigin?: string }
): string {
  return originFromSettingOrRequest(env, opts?.requestOrigin);
}

/** Connection OAuth redirect origin. */
export function connectionLinkOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = configuredConsoleOrigin(env);
  if (configured) return configured;
  const node = (env.NODE_ENV ?? "").trim().toLowerCase();
  if (node !== "production") return "http://127.0.0.1:3000";
  throw new Error("CLAWQL_CONSOLE_ORIGIN required to start OAuth");
}
