/**
 * Hosts a document tool may call. Localhost is always allowed.
 * Operators list extra internal compose hosts in CLAWQL_DOCUMENT_INTERNAL_HOSTS.
 */

export function documentInternalHosts(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env.CLAWQL_DOCUMENT_INTERNAL_HOSTS?.trim();
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

export function documentToolHostAllowed(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true;
    return documentInternalHosts(env).includes(host);
  } catch {
    return false;
  }
}
