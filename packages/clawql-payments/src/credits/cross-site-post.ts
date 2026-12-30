/**
 * Refuses a `/credits` form that another website sent through a visitor's browser.
 *
 * Browsers say where a request came from, and a website cannot change these headers.
 * Programs such as curl and the CLI send none of them, so they are not affected.
 */
import type { NextFunction, Request, Response } from "express";
import { Effect } from "effect";
import { creditsHateoasBase } from "./deeplinks.js";
import { renderCreditsHateoasPage, wantsHtml } from "./hateoas-html.js";

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

function hostOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).host || undefined : undefined;
}

/** `gw.example:443` and `gw.example` are the same host on an https address. */
function sameHost(origin: URL, host: string): boolean {
  return hostOf(`${origin.protocol}//${host.trim()}`) === origin.host;
}

/** Why the request is refused, or null when it may continue. */
export function crossSitePostRefusal(
  req: Pick<Request, "method" | "headers">,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (READ_ONLY.has(req.method.toUpperCase())) return null;

  // Compared by the browser itself, so this also works behind a proxy that changes the host.
  // "same-site" is refused too: it covers other subdomains and other ports.
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined) {
    return site === "same-origin" || site === "none"
      ? null
      : "This form was sent from another website, so nothing was changed.";
  }

  // Browsers leave out Sec-Fetch-Site on plain http, except on localhost.
  const origin = req.headers.origin;
  if (origin === undefined) return null;
  if (!URL.canParse(origin)) {
    return "The browser did not say which website sent this form, so nothing was changed. Open this page over https, or on localhost.";
  }
  const from = new URL(origin);
  const forwarded = req.headers["x-forwarded-host"];
  const ours = [
    req.headers.host,
    // Behind a proxy. Another website cannot make a browser send this header.
    String(forwarded ?? "").split(",")[0],
    hostOf(Effect.runSync(creditsHateoasBase(env))),
  ];
  return ours.some((host) => host?.trim() && sameHost(from, host))
    ? null
    : "This form was sent from another website, so nothing was changed.";
}

export function refuseCrossSitePosts(
  env: NodeJS.ProcessEnv = process.env
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    const refusal = crossSitePostRefusal(req, env);
    if (!refusal) return next();
    if (!Effect.runSync(wantsHtml(req.get("accept") ?? undefined))) {
      res.status(403).json({ error: refusal });
      return;
    }
    res
      .status(403)
      .type("html")
      .send(
        Effect.runSync(
          renderCreditsHateoasPage({
            title: "Not allowed",
            bodyHtml: `<h1 class="page-title">Not allowed</h1>
          <p class="err">${refusal}</p>
          <div class="cta-row"><a class="btn" href="/credits">Home</a></div>`,
            hideLinksPanel: true,
          })
        )
      );
  };
}
