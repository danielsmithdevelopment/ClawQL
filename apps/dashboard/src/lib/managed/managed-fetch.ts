/**
 * Browser fetch helper for managed console APIs.
 * On 401, redirect to `/login?next=…` so cookie-only gates cannot leave a dead UI.
 */

export type ManagedFetchOptions = RequestInit & {
  /** When false, 401 is returned to the caller (e.g. login form). Default true. */
  readonly redirectOn401?: boolean;
};

function loginRedirectUrl(): string {
  if (typeof window === "undefined") return "/login";
  const next = `${window.location.pathname}${window.location.search}`;
  if (!next || next === "/" || next.startsWith("/login")) return "/login";
  return `/login?next=${encodeURIComponent(next)}`;
}

export async function managedFetch(
  input: RequestInfo | URL,
  init?: ManagedFetchOptions
): Promise<Response> {
  const { redirectOn401 = true, ...rest } = init ?? {};
  const res = await fetch(input, rest);
  if (redirectOn401 && res.status === 401 && typeof window !== "undefined") {
    window.location.assign(loginRedirectUrl());
  }
  return res;
}
