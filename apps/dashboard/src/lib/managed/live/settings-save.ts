/**
 * Persist org Settings general fields under org-scoped $CLAWQL_HOME.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { liveConsoleAddress } from "@/lib/managed/live/settings";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type ManagedSettingsPatch = {
  readonly name?: string;
  readonly timeZone?: string;
  readonly securityContact?: string;
  readonly idleTimeoutMinutes?: number;
  readonly maxSessionMinutes?: number;
  /** Agent Chat: refuse host_env model credentials; require org vault. */
  readonly agentChatRequireOrgVaultCredentials?: boolean;
};

export type ManagedSettingsSaved = {
  readonly org: {
    readonly name: string;
    readonly consoleAddress: string;
    readonly dataRegion: string;
    readonly timeZone: string;
    readonly securityContact: string;
  };
  readonly idleTimeoutMinutes?: number;
  readonly maxSessionMinutes?: number;
  readonly agentChatRequireOrgVaultCredentials?: boolean;
  readonly source: "live";
};

export type StoredSettings = {
  version: 1;
  name: string;
  timeZone: string;
  securityContact: string;
  idleTimeoutMinutes?: number;
  maxSessionMinutes?: number;
  agentChatRequireOrgVaultCredentials?: boolean;
  updatedAt: string;
};

export const resolveSettingsPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "settings.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function parseStored(path: string, parsed: Record<string, unknown>): StoredSettings {
  if (parsed.version !== 1) {
    throw new Error(`corrupt settings file (unsupported version): ${path}`);
  }
  const name = parsed.name;
  const timeZone = parsed.timeZone;
  const securityContact = parsed.securityContact;
  const updatedAt = parsed.updatedAt;
  if (
    typeof name !== "string" ||
    typeof timeZone !== "string" ||
    typeof securityContact !== "string"
  ) {
    throw new Error(`corrupt settings file (string fields): ${path}`);
  }
  if (typeof updatedAt !== "string" || !updatedAt.trim()) {
    throw new Error(`corrupt settings file (updatedAt): ${path}`);
  }
  const idleTimeoutMinutes = parsed.idleTimeoutMinutes;
  const maxSessionMinutes = parsed.maxSessionMinutes;
  const agentChatRequireOrgVaultCredentials = parsed.agentChatRequireOrgVaultCredentials;
  if (
    idleTimeoutMinutes !== undefined &&
    (typeof idleTimeoutMinutes !== "number" || !Number.isFinite(idleTimeoutMinutes))
  ) {
    throw new Error(`corrupt settings file (idleTimeoutMinutes): ${path}`);
  }
  if (
    maxSessionMinutes !== undefined &&
    (typeof maxSessionMinutes !== "number" || !Number.isFinite(maxSessionMinutes))
  ) {
    throw new Error(`corrupt settings file (maxSessionMinutes): ${path}`);
  }
  if (
    agentChatRequireOrgVaultCredentials !== undefined &&
    typeof agentChatRequireOrgVaultCredentials !== "boolean"
  ) {
    throw new Error(`corrupt settings file (agentChatRequireOrgVaultCredentials): ${path}`);
  }
  return {
    version: 1,
    name,
    timeZone,
    securityContact,
    idleTimeoutMinutes: typeof idleTimeoutMinutes === "number" ? idleTimeoutMinutes : undefined,
    maxSessionMinutes: typeof maxSessionMinutes === "number" ? maxSessionMinutes : undefined,
    agentChatRequireOrgVaultCredentials:
      typeof agentChatRequireOrgVaultCredentials === "boolean"
        ? agentChatRequireOrgVaultCredentials
        : undefined,
    updatedAt,
  };
}

async function readStored(path: string, env?: NodeJS.ProcessEnv): Promise<StoredSettings | null> {
  const parsed = await readJsonObjectFile(path, env);
  if (!parsed) return null;
  return parseStored(path, parsed);
}

/** Load Dashboard/settings.json when present; null only if missing. Corrupt files fail. */
export const loadStoredSettingsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredSettings | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveSettingsPathEffect(input);
    return yield* Effect.tryPromise({
      try: () => readStored(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const saveManagedSettingsEffect = (input: {
  readonly session: ManagedSession;
  readonly patch: ManagedSettingsPatch;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedSettingsSaved, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveSettingsPathEffect({ orgId: input.session.orgId, env });
    const next = yield* Effect.tryPromise({
      try: async () => {
        let saved!: StoredSettings;
        await updateJsonObject(
          path,
          (parsed) => {
            const existing = parsed ? parseStored(path, parsed) : null;
            saved = {
              version: 1,
              name:
                (
                  input.patch.name ??
                  existing?.name ??
                  input.session.orgName ??
                  "Your organization"
                ).trim() || "Your organization",
              timeZone: (input.patch.timeZone ?? existing?.timeZone ?? "UTC").trim() || "UTC",
              securityContact: (
                input.patch.securityContact ??
                existing?.securityContact ??
                input.session.email ??
                ""
              ).trim(),
              idleTimeoutMinutes: input.patch.idleTimeoutMinutes ?? existing?.idleTimeoutMinutes,
              maxSessionMinutes: input.patch.maxSessionMinutes ?? existing?.maxSessionMinutes,
              agentChatRequireOrgVaultCredentials:
                input.patch.agentChatRequireOrgVaultCredentials ??
                existing?.agentChatRequireOrgVaultCredentials,
              updatedAt: new Date().toISOString(),
            };
            return saved as unknown as Record<string, unknown>;
          },
          env
        );
        return saved;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "settings.update",
      outcome: "Saved organization settings",
      tone: "ok",
    });
    return {
      org: {
        name: next.name,
        consoleAddress: liveConsoleAddress(env),
        dataRegion: "—",
        timeZone: next.timeZone,
        securityContact: next.securityContact,
      },
      idleTimeoutMinutes: next.idleTimeoutMinutes,
      maxSessionMinutes: next.maxSessionMinutes,
      agentChatRequireOrgVaultCredentials: next.agentChatRequireOrgVaultCredentials,
      source: "live" as const,
    };
  });
