import { join } from "node:path";
import {
  getMcpRequestContext,
  readJsonObjectFile,
  resolveContainedOrgHomeEffect,
  resolveStateHome,
  updateJsonObject,
} from "clawql-core";
import { Effect } from "effect";

import { APPROVAL_TIMEOUT } from "./config.js";

export type UserSettings = {
  readonly evidenceDetail: "summary" | "full";
  readonly approvalTimeoutMinutes: number;
  readonly showRedactedPlaceholders: boolean;
};

const DEFAULT_SETTINGS: UserSettings = {
  evidenceDetail: "summary",
  approvalTimeoutMinutes: APPROVAL_TIMEOUT.defaultMinutes,
  showRedactedPlaceholders: true,
};

/** Settings belong to one person in one company. A gateway serves many companies. */
export type SettingsOwner = { readonly orgId?: string; readonly personId: string };

export function settingsOwner(): SettingsOwner {
  const ctx = getMcpRequestContext();
  return {
    orgId: ctx?.orgId?.trim() || ctx?.tenantId?.trim() || undefined,
    personId: ctx?.ownerUserId?.trim() || ctx?.sub?.trim() || "local",
  };
}

/** The same person as one string, for records that are kept in memory. */
export function settingsUserId(): string {
  const { orgId, personId } = settingsOwner();
  return JSON.stringify([orgId ?? "", personId]);
}

/** In the shared state database when there is one, so that every gateway reads the same values. */
async function settingsPath(orgId: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  const root = resolveStateHome(env);
  const home = orgId
    ? await Effect.runPromise(resolveContainedOrgHomeEffect({ home: root, orgId }))
    : root;
  return join(home, "Dashboard", "chatgpt-settings.json");
}

function asSettings(value: unknown): UserSettings {
  const saved = (value ?? {}) as Partial<UserSettings>;
  return {
    evidenceDetail: saved.evidenceDetail === "full" ? "full" : DEFAULT_SETTINGS.evidenceDetail,
    approvalTimeoutMinutes: clampTimeout(Number(saved.approvalTimeoutMinutes ?? NaN)),
    showRedactedPlaceholders:
      typeof saved.showRedactedPlaceholders === "boolean"
        ? saved.showRedactedPlaceholders
        : DEFAULT_SETTINGS.showRedactedPlaceholders,
  };
}

/** Own properties only: a person id is outside text and could be `__proto__`. */
const savedFor = (file: Record<string, unknown> | null, personId: string): unknown =>
  file && Object.hasOwn(file, personId) ? file[personId] : undefined;

export function defaultUserSettings(): UserSettings {
  return { ...DEFAULT_SETTINGS };
}

export async function readUserSettings(
  { orgId, personId }: SettingsOwner,
  env: NodeJS.ProcessEnv = process.env
): Promise<UserSettings> {
  return asSettings(
    savedFor(await readJsonObjectFile(await settingsPath(orgId, env), env), personId)
  );
}

export async function updateUserSettings(
  { orgId, personId }: SettingsOwner,
  set: Partial<UserSettings>,
  env: NodeJS.ProcessEnv = process.env
): Promise<UserSettings> {
  let next = defaultUserSettings();
  await updateJsonObject(
    await settingsPath(orgId, env),
    (file) => {
      const changed = Object.entries(set).filter(([, value]) => value !== undefined);
      next = asSettings({
        ...asSettings(savedFor(file, personId)),
        ...Object.fromEntries(changed),
      });
      return Object.fromEntries([...Object.entries(file ?? {}), [personId, next]]);
    },
    env
  );
  return next;
}

function clampTimeout(minutes: number): number {
  if (!Number.isFinite(minutes)) return APPROVAL_TIMEOUT.defaultMinutes;
  return Math.min(
    APPROVAL_TIMEOUT.maxMinutes,
    Math.max(APPROVAL_TIMEOUT.minMinutes, Math.round(minutes))
  );
}

export async function settingsReadPayload(
  owner: SettingsOwner,
  env: NodeJS.ProcessEnv = process.env
): Promise<{
  schema: Record<string, unknown>;
  layout: unknown[];
  values: Record<string, unknown>;
}> {
  const values = await readUserSettings(owner, env);
  return {
    schema: {
      type: "object",
      properties: {
        evidenceDetail: {
          type: "string",
          enum: ["summary", "full"],
          title: "Evidence tab detail",
          description: "Summary or full tool-call detail in the Evidence tab",
        },
        approvalTimeoutMinutes: {
          type: "integer",
          minimum: APPROVAL_TIMEOUT.minMinutes,
          maximum: APPROVAL_TIMEOUT.maxMinutes,
          title: "Approval timeout (minutes)",
          description: "Bounded by admin policy",
        },
        showRedactedPlaceholders: {
          type: "boolean",
          title: "Show redacted spans as labeled placeholders",
        },
      },
      required: ["evidenceDetail", "approvalTimeoutMinutes", "showRedactedPlaceholders"],
    },
    layout: [
      {
        kind: "group",
        title: "Preferences",
        items: [
          { kind: "property", property: "evidenceDetail" },
          { kind: "property", property: "approvalTimeoutMinutes" },
          { kind: "property", property: "showRedactedPlaceholders" },
        ],
      },
      {
        kind: "group",
        title: "Actions",
        items: [
          {
            kind: "tool",
            tool: "clawql_console",
            title: "Open console",
            description: "Open the ClawQL sidebar console",
          },
        ],
      },
    ],
    values: { ...values },
  };
}
