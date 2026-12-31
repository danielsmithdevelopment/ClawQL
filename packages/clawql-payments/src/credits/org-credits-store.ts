/**
 * org-credits persistence. File mode keeps `$CLAWQL_HOME/Payments/org-credits.json`.
 * Postgres mode stores one encrypted row per org under `orgs/<orgId>/Payments/`.
 * Companies are listed from those rows, so a leftover row stays visible.
 */

import { join } from "node:path";
import {
  decryptOrgCreditsBody,
  encryptOrgCreditsBody,
  listPostgresJsonStatePaths,
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  stateDatabaseUrl,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";

import { resolveClawqlHome, resolveOrgCreditsPath } from "../config/paths.js";
import type { OrgCreditsFile, OrgRecord } from "./org.js";

const ORG_CREDITS_ROW = /^orgs\/([^/]+)\/Payments\/org-credits\.json$/;

function emptyFile(): OrgCreditsFile {
  return { version: 1, orgs: {} };
}

function parseFile(path: string, parsed: Record<string, unknown> | null): OrgCreditsFile {
  if (!parsed) return emptyFile();
  if (parsed.deleted === true) return emptyFile();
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

function orgFromParsed(
  orgId: string,
  path: string,
  parsed: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv
): OrgRecord | undefined {
  if (!parsed || parsed.deleted === true) return undefined;
  const file = parseFile(path, decryptFile(parsed, env));
  return file.orgs[orgId] ?? Object.values(file.orgs)[0];
}

async function listOrgIdsFromRows(env: NodeJS.ProcessEnv): Promise<string[]> {
  const rels = await listPostgresJsonStatePaths(env);
  const ids: string[] = [];
  for (const rel of rels) {
    const match = ORG_CREDITS_ROW.exec(rel);
    const orgId = match?.[1]?.trim() ?? "";
    if (!orgId) continue;
    ids.push(orgId);
  }
  return ids;
}

export async function loadOrgCreditsStore(
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgCreditsFile> {
  if (!usesPostgres(env)) {
    const path = resolveOrgCreditsPath(env);
    const parsed = await readJsonObjectFile(path, env);
    if (!parsed) return emptyFile();
    return parseFile(path, decryptFile(parsed, env));
  }
  const orgIds = await listOrgIdsFromRows(env);
  const orgs: Record<string, OrgRecord> = {};
  for (const orgId of orgIds) {
    const org = await loadOrgCreditsRecord(orgId, env);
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
  const parsed = await readJsonObjectFile(path, env);
  return orgFromParsed(key, path, parsed, env);
}

async function writeOrgRow(
  env: NodeJS.ProcessEnv,
  orgId: string,
  org: OrgRecord | null
): Promise<void> {
  const path = orgRowPath(env, orgId);
  if (!org) {
    await updateJsonObject(path, () => ({ version: 1, orgs: {}, deleted: true, orgId }), env);
    return;
  }
  const body = encryptFile({ version: 1, orgs: { [orgId]: org } }, env, true);
  await updateJsonObject(path, () => body, env);
}

export async function saveOrgCreditsStore(
  file: OrgCreditsFile,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (!usesPostgres(env)) {
    const path = resolveOrgCreditsPath(env);
    await writeJsonObjectFileAtomic(path, encryptFile(file, env, false), { mode: 0o600, env });
    return;
  }
  const previous = await listOrgIdsFromRows(env);
  const nextIds = Object.keys(file.orgs);
  for (const orgId of nextIds) {
    await writeOrgRow(env, orgId, file.orgs[orgId] ?? null);
  }
  for (const orgId of previous) {
    if (!file.orgs[orgId]) await writeOrgRow(env, orgId, null);
  }
}

export async function mutateOrgCreditsRecord<T>(
  orgId: string,
  env: NodeJS.ProcessEnv,
  change: (
    current: OrgRecord | undefined
  ) =>
    { next: OrgRecord | undefined; result: T } | Promise<{ next: OrgRecord | undefined; result: T }>
): Promise<T> {
  const key = orgId.trim().toLowerCase();
  if (!key) throw new Error("orgId is required");
  if (!usesPostgres(env)) {
    return mutateOrgCreditsStore(env, async (file) => {
      const changed = await change(file.orgs[key]);
      if (!changed.next) delete file.orgs[key];
      else file.orgs[key] = changed.next;
      return changed.result;
    });
  }

  for (let attempt = 0; attempt < 50; attempt++) {
    const before = await loadOrgCreditsRecord(key, env);
    const working = before ? (JSON.parse(JSON.stringify(before)) as OrgRecord) : undefined;
    const changed = await change(working);
    const path = orgRowPath(env, key);
    try {
      await updateJsonObject(
        path,
        async (current) => {
          const latest = orgFromParsed(key, path, current, env);
          if (JSON.stringify(latest ?? null) !== JSON.stringify(before ?? null)) {
            throw new Error("org-credits conflict");
          }
          if (!changed.next) return { version: 1, orgs: {}, deleted: true, orgId: key };
          return encryptFile({ version: 1, orgs: { [key]: changed.next } }, env, true);
        },
        env
      );
      return changed.result;
    } catch (cause) {
      if (cause instanceof Error && cause.message === "org-credits conflict") continue;
      throw cause;
    }
  }
  throw new Error("org-credits update conflicted too many times");
}

export async function mutateOrgCreditsStore<T>(
  env: NodeJS.ProcessEnv,
  change: (file: OrgCreditsFile) => T | Promise<T>
): Promise<T> {
  if (!usesPostgres(env)) {
    const path = resolveOrgCreditsPath(env);
    let result!: T;
    await updateJsonObject(
      path,
      async (current) => {
        const file = current ? parseFile(path, decryptFile(current, env)) : emptyFile();
        result = await change(file);
        return encryptFile(file, env, false);
      },
      env
    );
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
        await updateJsonObject(
          path,
          async (current) => {
            const latest = orgFromParsed(orgId, path, current, env);
            if (JSON.stringify(latest ?? null) !== JSON.stringify(beforeOrg ?? null)) {
              throw new Error("org-credits conflict");
            }
            if (!nextOrg) return { version: 1, orgs: {}, deleted: true, orgId };
            return encryptFile({ version: 1, orgs: { [orgId]: nextOrg } }, env, true);
          },
          env
        );
      } catch (cause) {
        if (cause instanceof Error && cause.message === "org-credits conflict") {
          conflict = true;
          break;
        }
        throw cause;
      }
    }
    if (conflict) continue;
    return result;
  }
  throw new Error("org-credits update conflicted too many times");
}
