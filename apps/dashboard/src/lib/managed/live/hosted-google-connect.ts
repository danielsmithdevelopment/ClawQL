import { Effect } from "effect";

import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";

export const GOOGLE_CONNECT_UNAVAILABLE_CODE = "google_connect_unavailable" as const;
export const GOOGLE_CONNECT_UNAVAILABLE_MESSAGE = "Google connect is not available";

export function hostedGoogleConnectHidden(env: NodeJS.ProcessEnv = process.env): boolean {
  return Effect.runSync(isManagedMultiTenantModeEffect(env));
}

export function isHostedGoogleConnectBlocked(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return providerId.trim().toLowerCase() === "google" && hostedGoogleConnectHidden(env);
}
