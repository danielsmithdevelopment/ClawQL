/**
 * Path rules for Accept: text/markdown negotiation.
 * Matches apps/docs/src/middleware.ts: any path with a file extension other than
 * `.mdx` is served as a static asset (so `/auth.md` and `/AGENTS.md` are not
 * rewritten through the markdown map).
 */

export function normalizePath(pathname: string): string {
  if (pathname === "" || pathname === "/") return "/";
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** True when the request should skip the agent-markdown map and hit ASSETS. */
export function shouldPassThroughForMarkdown(path: string): boolean {
  if (path.startsWith("/.well-known") || path.startsWith("/api/")) {
    return true;
  }
  if (path.includes(".") && !path.endsWith(".mdx")) {
    const base = path.split("/").pop() ?? "";
    if (base.includes(".")) {
      return true;
    }
  }
  return false;
}
