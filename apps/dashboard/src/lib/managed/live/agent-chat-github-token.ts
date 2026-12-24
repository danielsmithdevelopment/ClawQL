/**
 * Resolve the GitHub token Agent Chat may use for an org.
 *
 * Org vault and Connections win. Host env is used only when org vault is
 * not required. In hosted mode `requireOrgVaultFromEnv` is always true, so
 * this module never reads the server's GitHub token. Never reads `gh` /
 * GitHub CLI credential files. Never logs or returns the token in errors.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { requireOrgVaultFromEnv } from "@/lib/managed/live/agent-chat-model-secrets";
import { materializeOrgConnectionVaultDataEffect } from "@/lib/managed/live/connection-accounts";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import { vaultProviderDataToEnv } from "@/lib/provider-vault-catalog";

export const CONNECT_GITHUB_REPOSITORIES_REASON = "Connect GitHub to see your repositories.";

async function readOrgProvidersVaultData(orgHome: string): Promise<Record<string, string>> {
  const path = join(orgHome, "vault", "providers.json");
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) data[k] = v.trim();
    }
    return data;
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return {};
    throw e;
  }
}

function hostGithubToken(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || "";
}

/**
 * Org vault and Connections win. Host env is used only when org vault is
 * not required. Never reads `gh` / GitHub CLI credential files.
 * Returns an empty string when there is no token.
 */
export const resolveAgentChatGithubTokenEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const requireOrgVault = requireOrgVaultFromEnv(env);

    if (orgId) {
      const orgHome = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
        Effect.catch(() => Effect.succeed(null as string | null))
      );
      if (orgHome) {
        const fileVault = yield* Effect.tryPromise({
          try: () => readOrgProvidersVaultData(orgHome),
          catch: () => ({}) as Record<string, string>,
        }).pipe(Effect.catch(() => Effect.succeed({} as Record<string, string>)));
        const connections = yield* materializeOrgConnectionVaultDataEffect({
          orgHome,
          orgId,
          env,
        });
        const merged = { ...fileVault, ...connections.vault };
        const fromVault = vaultProviderDataToEnv(merged).CLAWQL_GITHUB_TOKEN?.trim() || "";
        if (fromVault) return fromVault;
      }
    }

    if (requireOrgVault) return "";
    return hostGithubToken(env);
  });

/**
 * Child env for `gh`: drop any inherited server GitHub tokens, then add only
 * the token that was looked up. Setting `GH_TOKEN` here is the allowed path.
 */
export function envForGithubCli(env: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.CLAWQL_GITHUB_TOKEN;
  delete next.GITHUB_TOKEN;
  delete next.GH_TOKEN;
  if (token) {
    next.GH_TOKEN = token;
    next.GITHUB_TOKEN = token;
  }
  return next;
}
