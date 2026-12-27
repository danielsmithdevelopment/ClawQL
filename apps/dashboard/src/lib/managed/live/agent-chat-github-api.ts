/**
 * Small GitHub REST helpers shared by Agent Chat (repo list, PR checks, PR create).
 */

export type GithubHttpResponse = {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
};

export type GithubFetchInit = {
  readonly method?: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
};

export type GithubFetch = (url: string, init: GithubFetchInit) => Promise<GithubHttpResponse>;

export function githubApiBase(host: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLAWQL_GITHUB_API_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  if (host === "github.com" || host === "www.github.com") return "https://api.github.com";
  return `https://${host}/api/v3`;
}

export async function githubGetJson(
  fetchImpl: GithubFetch,
  url: string,
  token: string,
  options?: { readonly signal?: AbortSignal }
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; body?: unknown }> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ClawQL-Agent-Chat",
    },
    signal: options?.signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) return { ok: false, status: response.status, body };
  return { ok: true, body };
}

export async function githubPostJson(
  fetchImpl: GithubFetch,
  url: string,
  token: string,
  payload: unknown,
  options?: { readonly signal?: AbortSignal }
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; body?: unknown }> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ClawQL-Agent-Chat",
    },
    body: JSON.stringify(payload),
    signal: options?.signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) return { ok: false, status: response.status, body };
  return { ok: true, body };
}
