/**
 * org-credits persistence. File mode keeps `$CLAWQL_HOME/Payments/org-credits.json`.
 * Postgres mode stores one encrypted row per org under `orgs/<orgId>/Payments/`.
 */

import { join } from "node:path";
import {
  decryptOrgCreditsBody,
  encryptOrgCreditsBody,
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";

import { resolveClawqlHome, resolveOrgCreditsPath } from "../config/paths.js";
import type { OrgCreditsFile, OrgRecord } from "./org.js";

function emptyFile(): OrgCreditsFile {
  return { version: 1, orgs: {} };
}

function parseFile(path: string, parsed: Record<string, unknown> | null): OrgCreditsFile {
  if (!parsed) return emptyFile();
  if (parsed.version !== 1) {
    throw new Error(`corrupt org credits store (expected version 1): ${path}`);
  }
  if (!parsed.orgs || typeof parsed.orgs !== "object" || Array.isArray(parsed.orgs)) {
    throw new Error(`corrupt org credits store (expected orgs object): ${path}`);
  }
  return { version: 1, orgs: parsed.orgs as OrgCreditsFile["orgs"] };
}

function orgRowPath(env: NodeJS.ProcessEnv, orgId: string): string {
  return join(resolveClawqlHome(env), "orgs", orgId, "Payments", "org-credits.json");
}

function usesPostgres(env: NodeJS.ProcessEnv): boolean {
  return (
    Boolean(stateDatabaseUrl(env)) && shouldUsePostgresJsonState(resolveOrgCreditsPath(env), env)
  );
}

function decryptFile(
  body: Record<string, unknown>,
  env: NodeJS.ProcessEnv
): Record<string, unknown> {
  return decryptOrgCreditsBody(body, env);
}

function encryptFile(
  file: OrgCreditsFile,
  env: NodeJS.ProcessEnv,
  encryptSecrets: boolean
): Record<string, unknown> {
  const body = file as unknown as Record<string, unknown>;
  return encryptSecrets ? encryptOrgCreditsBody(body, env) : body;
}

async function loadIndexOrgIds(env: NodeJS.ProcessEnv): Promise<string[]> {
  const path = resolveOrgCreditsPath(env);
  const parsed = await readJsonObjectFile(path);
  if (!parsed) return [];
  if (Array.isArray(parsed.orgIds)) {
    return parsed.orgIds.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  }
  if (parsed.orgs && typeof parsed.orgs === "object" && !Array.isArray(parsed.orgs)) {
    throw new Error(
      `org-credits.json is still a combined file in Postgres mode; run state migrate --from-files`
    );
  }
  return [];
}

export async function loadOrgCreditsStore(
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgCreditsFile> {
  if (!usesPostgres(env)) {
    const path = resolveOrgCreditsPath(env);
    const parsed = await readJsonObjectFile(path);
    if (!parsed) return emptyFile();
    return parseFile(path, decryptFile(parsed, env));
  }
  const orgIds = await loadIndexOrgIds(env);
  const orgs: Record<string, OrgRecord> = {};
  for (const orgId of orgIds) {
    const path = orgRowPath(env, orgId);
    const parsed = await readJsonObjectFile(path);
    if (!parsed) continue;
    const file = parseFile(path, decryptFile(parsed, env));
    const org = file.orgs[orgId] ?? Object.values(file.orgs)[0];
    if (org) orgs[orgId] = org;
  }
  return { version: 1, orgs };
}

export async function loadOrgCreditsRecord(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  const key = orgId.trim().toLowerCase();
  if (!key) return undefined;
  if (!usesPostgres(env)) {
    const file = await loadOrgCreditsStore(env);
    return file.orgs[key];
  }
  const path = orgRowPath(env, key);
  const parsed = await readJsonObjectFile(path);
  if (!parsed) return undefined;
  const file = parseFile(path, decryptFile(parsed, env));
  return file.orgs[key] ?? Object.values(file.orgs)[0];
}

async function writeIndex(env: NodeJS.ProcessEnv, orgIds: string[]): Promise<void> {
  const path = resolveOrgCreditsPath(env);
  const next = { version: 1, orgIds: [...new Set(orgIds)].sort() };
  await updateJsonObject(path, () => next);
}

async function writeOrgRow(
  env: NodeJS.ProcessEnv,
  orgId: string,
  org: OrgRecord | null
): Promise<void> {
  const path = orgRowPath(env, orgId);
  if (!org) {
    await updateJsonObject(path, () => ({ version: 1, orgs: {}, deleted: true, orgId }));
    return;
  }
  const body = encryptFile({ version: 1, orgs: { [orgId]: org } }, env, true);
  await updateJsonObject(path, () => body);
}

export async function saveOrgCreditsStore(
  file: OrgCreditsFile,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (!usesPostgres(env)) {
    const path = resolveOrgCreditsPath(env);
    await writeJsonObjectFileAtomic(path, encryptFile(file, env, false), { mode: 0o600 });
    return;
  }
  const previous = await loadIndexOrgIds(env);
  const nextIds = Object.keys(file.orgs);
  for (const orgId of nextIds) {
    await writeOrgRow(env, orgId, file.orgs[orgId] ?? null);
  }
  for (const orgId of previous) {
    if (!file.orgs[orgId]) await writeOrgRow(env, orgId, null);
  }
  await writeIndex(env, nextIds);
}

export async function mutateOrgCreditsStore<T>(
  env: NodeJS.ProcessEnv,
  change: (file: OrgCreditsFile) => T | Promise<T>
): Promise<T> {
  if (!usesPostgres(env)) {
    const path = resolveOrgCreditsPath(env);
    let result!: T;
    await updateJsonObject(path, async (current) => {
      const file = current ? parseFile(path, decryptFile(current, env)) : emptyFile();
      result = await change(file);
      return encryptFile(file, env, false);
    });
    return result;
  }

  for (let attempt = 0; attempt < 50; attempt++) {
    const before = await loadOrgCreditsStore(env);
    const working: OrgCreditsFile = JSON.parse(JSON.stringify(before)) as OrgCreditsFile;
    const result = await change(working);
    const ids = new Set([...Object.keys(before.orgs), ...Object.keys(working.orgs)]);
    let conflict = false;
    for (const orgId of ids) {
      const beforeOrg = before.orgs[orgId];
      const nextOrg = working.orgs[orgId];
      if (JSON.stringify(beforeOrg ?? null) === JSON.stringify(nextOrg ?? null)) continue;
      const path = orgRowPath(env, orgId);
      try {
        await updateJsonObject(path, async (current) => {
          const latest = current ? parseFile(path, decryptFile(current, env)) : emptyFile();
          const latestOrg = latest.orgs[orgId] ?? Object.values(latest.orgs)[0];
          if (JSON.stringify(latestOrg ?? null) !== JSON.stringify(beforeOrg ?? null)) {
            throw new Error("org-credits conflict");
          }
          if (!nextOrg) return { version: 1, orgs: {}, deleted: true, orgId };
          return encryptFile({ version: 1, orgs: { [orgId]: nextOrg } }, env, true);
        });
      } catch (cause) {
        if (cause instanceof Error && cause.message === "org-credits conflict") {
          conflict = true;
          break;
        }
        throw cause;
      }
    }
    if (conflict) continue;
    const nextIds = Object.keys(working.orgs).sort();
    const beforeIds = Object.keys(before.orgs).sort();
    if (JSON.stringify(nextIds) !== JSON.stringify(beforeIds)) {
      await updateJsonObject(resolveOrgCreditsPath(env), async (current) => {
        const latest = current && Array.isArray(current.orgIds) ? current.orgIds : [];
        const latestIds = latest.filter((id): id is string => typeof id === "string").sort();
        if (JSON.stringify(latestIds) !== JSON.stringify(beforeIds) && latestIds.length > 0) {
          throw new Error("org-credits conflict");
        }
        return { version: 1, orgIds: nextIds };
      }).catch((cause) => {
        if (cause instanceof Error && cause.message === "org-credits conflict") {
          conflict = true;
          return { version: 1, orgIds: nextIds };
        }
        throw cause;
      });
    }
    if (conflict) continue;
    return result;
  }
  throw new Error("org-credits update conflicted too many times");
}
