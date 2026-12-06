/**
 * Markdown for Agents — Accept: text/markdown on Cloudflare Pages.
 * Only runs for routes not excluded by public/_routes.json.
 * Static assets, discovery files, and `.md` paths fall through to ASSETS.
 * @see https://developers.cloudflare.com/fundamentals/reference/markdown-for-agents/
 */

import { linkHeader } from "./link-header";
import {
  normalizePath,
  shouldPassThroughForMarkdown,
} from "./markdown-negotiate";

interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
}

type MarkdownMap = Record<string, string>;

let cachedMap: MarkdownMap | null = null;

async function loadMarkdownMap(env: Env): Promise<MarkdownMap> {
  if (cachedMap) return cachedMap;
  const res = await env.ASSETS.fetch(
    new Request("https://assets.local/agent-markdown.json"),
  );
  if (!res.ok) return {};
  cachedMap = (await res.json()) as MarkdownMap;
  return cachedMap;
}

export async function onRequestGet(context: {
  request: Request;
  next: () => Promise<Response>;
  env: Env;
}) {
  const accept = context.request.headers.get("accept") ?? "";
  if (!/\btext\/markdown\b/i.test(accept)) {
    // HTML (and other) requests: let ASSETS serve. _headers supplies Link /
    // security headers without a middleware Function on every asset.
    return context.next();
  }

  const url = new URL(context.request.url);
  const path = normalizePath(url.pathname);

  // Match production Next middleware: .md / .txt / images / etc. pass through.
  if (shouldPassThroughForMarkdown(path)) {
    return context.next();
  }

  const map = await loadMarkdownMap(context.env);
  let body = map[path];
  let status = 200;

  if (body === undefined) {
    body =
      map["/404"] ??
      `# Not found\n\nThe path \`${path}\` was not found on ${url.origin}.\n\nTry [home](${url.origin}/), [llms.txt](${url.origin}/llms.txt), [AGENTS.md](${url.origin}/AGENTS.md), [auth.md](${url.origin}/auth.md), or [sitemap](${url.origin}/sitemap.xml).\n`;
    status = 404;
  }

  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "x-markdown-tokens": String(Math.ceil(body.length / 4)),
      Vary: "Accept",
      Link: linkHeader(url.origin),
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
