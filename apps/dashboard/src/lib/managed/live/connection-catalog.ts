/**
 * Console connection provider catalog — bundled OpenAPI/GraphQL vendors plus
 * auth method hints (API key / token vs OAuth where clawql-auth supports it).
 */
import { listBundledProviderIds } from "clawql-api";
import { PROVIDER_AUTH_METHOD, type OutboundAuthMethod } from "clawql-auth";

import { hostedGoogleConnectHidden } from "@/lib/managed/live/hosted-google-connect";

export type ConnectionCatalogAuthMethod = "api_key" | "oauth_code" | "oauth_client_credentials";

export type ConnectionCatalogEntry = {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly authMethods: readonly ConnectionCatalogAuthMethod[];
  /** Provider vault property when API key / token auth is used. */
  readonly vaultProperty?: string;
  /** Env key injected for gateway execute (never returned to the browser). */
  readonly envKey?: string;
  readonly defaultAuthMethod: ConnectionCatalogAuthMethod;
};

/** Map bundled / console provider ids → vault KV property + env key. */
const PROVIDER_VAULT_MAP: Readonly<
  Record<string, { vaultProperty: string; envKey: string; label: string }>
> = {
  openai: {
    vaultProperty: "openaiApiKey",
    envKey: "OPENAI_API_KEY",
    label: "OpenAI",
  },
  anthropic: {
    vaultProperty: "anthropicApiKey",
    envKey: "ANTHROPIC_API_KEY",
    label: "Anthropic",
  },
  xai: {
    vaultProperty: "xaiApiKey",
    envKey: "XAI_API_KEY",
    label: "xAI",
  },
  github: {
    vaultProperty: "githubToken",
    envKey: "CLAWQL_GITHUB_TOKEN",
    label: "GitHub",
  },
  slack: {
    vaultProperty: "slackToken",
    envKey: "CLAWQL_SLACK_TOKEN",
    label: "Slack",
  },
  google: {
    vaultProperty: "googleAccessToken",
    envKey: "CLAWQL_GOOGLE_ACCESS_TOKEN",
    label: "Google",
  },
  linear: {
    vaultProperty: "linearApiKey",
    envKey: "LINEAR_API_KEY",
    label: "Linear",
  },
  notion: {
    vaultProperty: "notionApiToken",
    envKey: "NOTION_API_TOKEN",
    label: "Notion",
  },
  cloudflare: {
    vaultProperty: "cloudflareApiToken",
    envKey: "CLAWQL_CLOUDFLARE_API_TOKEN",
    label: "Cloudflare",
  },
  onyx: {
    vaultProperty: "onyxApiToken",
    envKey: "ONYX_API_TOKEN",
    label: "Onyx",
  },
  paperless: {
    vaultProperty: "paperlessApiToken",
    envKey: "PAPERLESS_API_TOKEN",
    label: "Paperless",
  },
  jira: {
    vaultProperty: "atlassianApiToken",
    envKey: "CLAWQL_ATLASSIAN_TOKEN",
    label: "Jira",
  },
  bitbucket: {
    vaultProperty: "atlassianApiToken",
    envKey: "CLAWQL_ATLASSIAN_TOKEN",
    label: "Bitbucket",
  },
  atlassian: {
    vaultProperty: "atlassianApiToken",
    envKey: "CLAWQL_ATLASSIAN_TOKEN",
    label: "Atlassian",
  },
  n8n: {
    vaultProperty: "n8nApiKey",
    envKey: "N8N_API_KEY",
    label: "n8n",
  },
  sentry: {
    vaultProperty: "sentryToken",
    envKey: "SENTRY_AUTH_TOKEN",
    label: "Sentry",
  },
  docling: {
    vaultProperty: "doclingApiKey",
    envKey: "DOCLING_API_KEY",
    label: "Docling",
  },
  nextcloud: {
    vaultProperty: "nextcloudAppPassword",
    envKey: "NEXTCLOUD_APP_PASSWORD",
    label: "Nextcloud",
  },
  gemini: {
    vaultProperty: "geminiApiKey",
    envKey: "GEMINI_API_KEY",
    label: "Google Gemini",
  },
  coneshare: {
    vaultProperty: "coneshareApiToken",
    envKey: "CONESHARE_API_TOKEN",
    label: "ConeShare",
  },
};

function titleCaseId(id: string): string {
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

function authMethodsFor(providerId: string): ConnectionCatalogAuthMethod[] {
  const preferred = PROVIDER_AUTH_METHOD[providerId] as OutboundAuthMethod | undefined;
  const methods: ConnectionCatalogAuthMethod[] = [];
  if (preferred === "oauth_code" || providerId === "google" || providerId === "slack_user") {
    methods.push("oauth_code");
  }
  if (preferred === "oauth_client_credentials" || providerId === "microsoft") {
    methods.push("oauth_client_credentials");
  }
  // API key / token whenever we have a vault mapping (or no OAuth-only preference).
  if (PROVIDER_VAULT_MAP[providerId] || preferred === "api_key" || !preferred) {
    if (providerId !== "google" && providerId !== "microsoft") {
      methods.push("api_key");
    }
  }
  if (methods.length === 0) methods.push("api_key");
  return [...new Set(methods)];
}

const OAUTH_ONLY_EXTRA = ["google", "microsoft"] as const;

/** Catalog entries customers can add from the managed console. */
export function listConnectionCatalog(): readonly ConnectionCatalogEntry[] {
  const ids = new Set([
    ...listBundledProviderIds(),
    ...OAUTH_ONLY_EXTRA,
    ...Object.keys(PROVIDER_VAULT_MAP),
  ]);
  // Prefer curated default pack first, then the rest alphabetically.
  const preferred = [
    "openai",
    "anthropic",
    "gemini",
    "xai",
    "github",
    "slack",
    "linear",
    "notion",
    "cloudflare",
    "google",
    "microsoft",
    "onyx",
  ];
  const ordered = [
    ...preferred.filter((id) => ids.has(id)),
    ...[...ids].filter((id) => !preferred.includes(id)).sort(),
  ];

  return ordered.map((id) => {
    const vault = PROVIDER_VAULT_MAP[id];
    const methods = authMethodsFor(id);
    const defaultAuthMethod =
      methods.find((m) => m === "oauth_code") &&
      (PROVIDER_AUTH_METHOD[id] === "oauth_code" || id === "google")
        ? "oauth_code"
        : methods[0]!;
    return {
      id,
      name: vault?.label ?? titleCaseId(id),
      summary:
        defaultAuthMethod === "oauth_code"
          ? "Sign in with OAuth — tokens stay on the server"
          : defaultAuthMethod === "oauth_client_credentials"
            ? "App credentials via OAuth client credentials"
            : "API key or token — stored encrypted for this org",
      authMethods: methods,
      vaultProperty: vault?.vaultProperty,
      envKey: vault?.envKey,
      defaultAuthMethod,
    };
  });
}

export function findConnectionCatalogEntry(providerId: string): ConnectionCatalogEntry | undefined {
  const id = providerId.trim().toLowerCase();
  return listConnectionCatalog().find((e) => e.id === id);
}

/** Catalog shown to customers. Hosted mode hides Google until T20. */
export function listConnectionCatalogForConsole(
  env: NodeJS.ProcessEnv = process.env
): readonly ConnectionCatalogEntry[] {
  const catalog = listConnectionCatalog();
  if (!hostedGoogleConnectHidden(env)) return catalog;
  return catalog.filter((entry) => entry.id !== "google");
}
