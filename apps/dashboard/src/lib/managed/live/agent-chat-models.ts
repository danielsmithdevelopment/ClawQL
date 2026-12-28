/**
 * Remember model ids an agent reported for Cloud Agent Chat.
 * Stores labels only. Does not read credential files.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

type Catalog = {
  version: 1;
  providers: Record<string, string[]>;
};

async function catalogPath(orgId: string, env: NodeJS.ProcessEnv): Promise<string> {
  return Effect.runPromise(
    resolveManagedStorePathEffect({
      orgId,
      segments: ["Dashboard", "agent-models.json"],
      env,
    }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)))
  );
}

export async function readProviderModels(
  orgId: string,
  providerId: string,
  env: NodeJS.ProcessEnv
): Promise<string[]> {
  try {
    const parsed = await readJsonObjectFile(await catalogPath(orgId, env), env);
    const providers = parsed && typeof parsed === "object" ? (parsed as Catalog).providers : null;
    const models = providers?.[providerId];
    return Array.isArray(models)
      ? models.filter((model) => typeof model === "string" && model.trim())
      : [];
  } catch {
    return [];
  }
}

export async function rememberProviderModels(
  orgId: string,
  providerId: string,
  models: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<void> {
  const cleaned = [...new Set(models.map((model) => model.trim()).filter(Boolean))];
  if (cleaned.length === 0) return;
  const path = await catalogPath(orgId, env);
  await updateJsonObject(
    path,
    (parsed) => {
      const catalog = parsed as Catalog | null;
      const providers = catalog?.version === 1 && catalog.providers ? { ...catalog.providers } : {};
      providers[providerId] = cleaned;
      return { version: 1, providers };
    },
    env
  );
}

export function modelsFromConfig(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return [];
  for (const option of configOptions) {
    if (!option || typeof option !== "object") continue;
    const row = option as {
      id?: unknown;
      category?: unknown;
      options?: unknown;
      currentValue?: unknown;
    };
    if (row.id !== "model" && row.category !== "model") continue;
    const models: string[] = [];
    if (Array.isArray(row.options)) {
      for (const item of row.options) {
        if (!item || typeof item !== "object") continue;
        const value = (item as { value?: unknown }).value;
        if (typeof value === "string" && value.trim()) models.push(value.trim());
      }
    }
    if (typeof row.currentValue === "string" && row.currentValue.trim()) {
      models.unshift(row.currentValue.trim());
    }
    return [...new Set(models)];
  }
  return [];
}
