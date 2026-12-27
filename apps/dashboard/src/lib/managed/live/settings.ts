import { Effect } from "effect";

import {
  managedOrgId,
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import { SETTINGS_NETWORK, SETTINGS_ORG, SETTINGS_PRIVACY } from "@/lib/managed/fixtures-ops";
import { resolveConsoleOrigin } from "@/lib/managed/console-origin";
import { loadStoredSettingsEffect } from "@/lib/managed/live/settings-save";

export type ManagedSettingsOrg = {
  readonly name: string;
  readonly consoleAddress: string;
  readonly dataRegion: string;
  readonly timeZone: string;
  readonly securityContact: string;
};

export type ManagedSettingsRetentionRow = {
  readonly label: string;
  readonly help: string;
  readonly value: string;
  readonly locked?: boolean;
};

export type ManagedSettingsBundle = {
  readonly org: ManagedSettingsOrg;
  readonly webhookHosts: readonly { readonly host: string; readonly subscriptions: number }[];
  readonly egressDomains: readonly string[];
  readonly retention: readonly ManagedSettingsRetentionRow[];
  /** Agent Chat: refuse host_env model API keys; require org vault (default off). */
  readonly agentChatRequireOrgVaultCredentials?: boolean;
  /** Optional audit log retention preference in days (undefined by default; no automatic deletion). */
  readonly auditLogRetentionDays?: number;
};

export function liveConsoleAddress(env: NodeJS.ProcessEnv): string {
  const fromEnv =
    env.NEXT_PUBLIC_CLAWQL_CONSOLE_HOST?.trim() ||
    env.CLAWQL_CONSOLE_HOST?.trim() ||
    env.NEXT_PUBLIC_CLAWQL_GATEWAY_URL?.trim();
  if (fromEnv) {
    try {
      return new URL(fromEnv.includes("://") ? fromEnv : `https://${fromEnv}`).host;
    } catch {
      return fromEnv.replace(/^https?:\/\//, "").replace(/\/$/, "");
    }
  }
  try {
    return new URL(resolveConsoleOrigin(env)).host;
  } catch {
    return resolveConsoleOrigin(env)
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "");
  }
}

function emptySettings(env: NodeJS.ProcessEnv, orgId?: string): ManagedSettingsBundle {
  const id = (orgId ?? managedOrgId(env) ?? "").trim();
  const name = id
    ? id
        .replace(/^org_/, "")
        .replace(/[_-]+/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase())
    : "Your organization";
  return {
    org: {
      name,
      consoleAddress: liveConsoleAddress(env),
      dataRegion: "—",
      timeZone: "—",
      securityContact: "",
    },
    webhookHosts: [],
    egressDomains: [],
    // Empty until a fuller settings store exists (hosts/retention are shells).
    retention: [],
  };
}

const FIXTURE_SETTINGS: ManagedSettingsBundle = {
  org: { ...SETTINGS_ORG },
  webhookHosts: [...SETTINGS_NETWORK.webhookHosts],
  egressDomains: [...SETTINGS_NETWORK.egressDomains],
  retention: SETTINGS_PRIVACY.retention,
};

function applyStoredOverlay(
  base: ManagedSettingsBundle,
  stored: {
    readonly name: string;
    readonly timeZone: string;
    readonly securityContact: string;
    readonly agentChatRequireOrgVaultCredentials?: boolean;
    readonly auditLogRetentionDays?: number;
  }
): ManagedSettingsBundle {
  return {
    ...base,
    org: {
      ...base.org,
      name: stored.name.trim() || base.org.name,
      timeZone: stored.timeZone.trim() || base.org.timeZone,
      securityContact: stored.securityContact,
    },
    agentChatRequireOrgVaultCredentials:
      stored.agentChatRequireOrgVaultCredentials === true
        ? true
        : base.agentChatRequireOrgVaultCredentials,
    auditLogRetentionDays:
      typeof stored.auditLogRetentionDays === "number"
        ? stored.auditLogRetentionDays
        : base.auditLogRetentionDays,
  };
}

export const getManagedSettingsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly orgName?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<ManagedSettingsBundle & { readonly source: "live" | "fixture" }> => {
  const env = input.env ?? process.env;
  const orgId = (input.orgId ?? managedOrgId(env) ?? "").trim();
  const shell = emptySettings(env, orgId || undefined);
  const withName = input.orgName?.trim()
    ? { ...shell, org: { ...shell.org, name: input.orgName.trim() } }
    : shell;

  const liveLoad: Effect.Effect<ManagedSettingsBundle> = orgId
    ? loadStoredSettingsEffect({ orgId, env }).pipe(
        Effect.map((stored) => (stored ? applyStoredOverlay(withName, stored) : withName)),
        Effect.orElseSucceed(() => withName)
      )
    : Effect.succeed(withName);

  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: FIXTURE_SETTINGS,
    empty: withName,
    env,
    // Acme fixture is only useful when it still carries demo hosts.
    isLiveUseful: (s) =>
      s.webhookHosts.length > 0 ||
      s.egressDomains.length > 0 ||
      Boolean(s.org.securityContact.includes("@")),
    // Prefer Dashboard/settings.json when saveManagedSettingsEffect wrote it.
    live: liveLoad,
  }).pipe(Effect.map(({ data, source }) => ({ ...data, source })));
};
