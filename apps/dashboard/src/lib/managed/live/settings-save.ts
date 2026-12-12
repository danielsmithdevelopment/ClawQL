/**
 * Persist org Settings general fields under org-scoped $CLAWQL_HOME.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { SETTINGS_ORG } from "@/lib/managed/fixtures-ops";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type ManagedSettingsPatch = {
  readonly name?: string;
  readonly timeZone?: string;
  readonly securityContact?: string;
  readonly idleTimeoutMinutes?: number;
  readonly maxSessionMinutes?: number;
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
  readonly source: "live";
};

export type StoredSettings = {
  version: 1;
  name: string;
  timeZone: string;
  securityContact: string;
  idleTimeoutMinutes?: number;
  maxSessionMinutes?: number;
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

async function readStored(path: string): Promise<StoredSettings | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as StoredSettings;
    if (parsed?.version !== 1) return null;
    return parsed;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
}

/** Load Dashboard/settings.json when present; null if missing or unreadable shape. */
export const loadStoredSettingsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<StoredSettings | null, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveSettingsPathEffect(input);
    return yield* Effect.tryPromise({
      try: () => readStored(path),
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
    const existing = yield* loadStoredSettingsEffect({ orgId: input.session.orgId, env });
    const next: StoredSettings = {
      version: 1,
      name: (input.patch.name ?? existing?.name ?? SETTINGS_ORG.name).trim() || SETTINGS_ORG.name,
      timeZone:
        (input.patch.timeZone ?? existing?.timeZone ?? SETTINGS_ORG.timeZone).trim() ||
        SETTINGS_ORG.timeZone,
      securityContact:
        (input.patch.securityContact ?? existing?.securityContact ?? SETTINGS_ORG.securityContact).trim() ||
        SETTINGS_ORG.securityContact,
      idleTimeoutMinutes: input.patch.idleTimeoutMinutes ?? existing?.idleTimeoutMinutes,
      maxSessionMinutes: input.patch.maxSessionMinutes ?? existing?.maxSessionMinutes,
      updatedAt: new Date().toISOString(),
    };
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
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
        consoleAddress: SETTINGS_ORG.consoleAddress,
        dataRegion: SETTINGS_ORG.dataRegion,
        timeZone: next.timeZone,
        securityContact: next.securityContact,
      },
      idleTimeoutMinutes: next.idleTimeoutMinutes,
      maxSessionMinutes: next.maxSessionMinutes,
      source: "live" as const,
    };
  });
