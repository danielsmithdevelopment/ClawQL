# Public sites → Astro migration plan

Implements [ADR 0018](../adr/0018-public-sites-astro-console-next.md): **`clawql.com`** and **`docs.clawql.com`** leave Next.js; **`cloud.clawql.com`** / `apps/dashboard` stay Next behind login.

## Goals

- Eliminate Next App Router **RSC flight** (`?_rsc=` / `?rsc=`) as a public attack / quota surface.
- One static-first stack for both public hosts (Astro → Cloudflare Pages / static assets).
- Preserve signup → cloud handoff, SEO, agent markdown / `llms.txt`, and docs content sync scripts.

## Non-goals

- Rewriting `apps/dashboard` (ADR 0012).
- Big-bang same-day cutover of both hosts without preview URLs.
- Changing Stripe / Supabase product contracts — only the HTML shell that calls them.

## Order of work

**Docs first** (operator decision 2026-10-29): largest public page set and primary scraper/`_rsc` burn surface. Marketing (`www`) follows once docs Astro has a preview URL.

| Phase | App                                      | Why                                                                                                                                    |
| ----- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **0** | Ops                                      | Keep docs WAF + middleware RSC guard live on **Next** until Astro cutover ([guardrails](./website-performance-workers-guardrails.md)). |
| **1** | `apps/docs-astro` → replaces `apps/docs` | Scaffold + content port; static HTML; drop OpenNext as HTML origin.                                                                    |
| **2** | `apps/www`                               | Marketing + signup; same Astro/Pages stack.                                                                                            |
| **3** | Cleanup                                  | Remove OpenNext deploy path, obsolete Worker gzip checks, Next-only CI for public apps.                                                |

## Phase 1 — `apps/docs-astro` (docs.clawql.com)

**In progress:** package at [`apps/docs-astro/`](../../apps/docs-astro/). Production remains [`apps/docs/`](../../apps/docs/) (Next) until DNS cutover.

1. ~~Scaffold Astro (TS + Tailwind v4 + MDX), static `output`, starter layout/nav.~~
2. ~~Bulk-import MDX / generated bodies / plugins / security training via `apps/docs-astro/scripts/import-from-next.mjs` (`prebuild`).~~ (~157 content pages + `/archive` + `/security/status`)
3. ~~Sidebar nav generated from imported tree; Next redirects mirrored in `astro.config.mjs`.~~
4. ~~Dual-write product skills (`/.well-known/agent-skills`) and `security-scan-history.json` into `apps/docs-astro/public`; CI `Docs Astro build` job.~~
   4b. ~~Static agent discovery on Astro: `/.well-known/agent-skills/index.json`, `agent-card.json`, `acp.json`, `api-catalog` (Next route handlers have no Astro equivalent until this lands). `scripts/generate-well-known.mjs` + CI asserts in `dist/`.~~
   4c. ~~Extended static discovery + markdown map: `auth.md`, `openapi.json`, `api/health`, `oauth-protected-resource`, `payments.json`, MCP `server-card.json`, `skill.md`, and `agent-markdown.json` (copied from Next `public/`).~~
   4d. **Discovery honesty (Pages):** do **not** ship `oauth-authorization-server` / `openid-configuration` with a Google issuer (RFC 8414 / OIDC issuer mismatch), and do **not** ship `ucp` advertising missing `/mcp` + shopping endpoints. Keep `oauth-protected-resource` only. `/api/analytics/pageview` stays Worker/Next-only (Astro has no pageview client).
5. Re-home upstream `sync-*.mjs` to emit into Astro content directly (optional cleanup — importer reads `apps/docs` today).
6. ~~Agent `Accept: text/markdown` on Pages Functions~~ (`functions/[[path]].ts` only; `.md` paths pass through to ASSETS like production; `_routes.json` excludes static assets; Link/security/content-types in `_headers`; `/api/v1` Pages Function returns 402).
7. ~~Preview deploy path~~ (`.github/workflows/deploy-docs-astro-pages.yml` + `scripts/deploy/deploy-docs-astro-to-pages.sh` → Pages project `clawql-docs-astro`). ~~Production hostname~~: `docs.clawql.com` serves Astro Pages Functions via Workers custom domain + edge proxy [`workers/clawql-docs-pages-proxy`](../../workers/clawql-docs-pages-proxy) (`scripts/deploy/deploy-docs-pages-proxy.sh`) because the deploy token lacks Zone DNS Edit for a native Pages CNAME. Prefer `scripts/deploy/ensure-docs-clawql-pages-domain.sh` once DNS Edit is available, then retire the proxy and the OpenNext `clawql-docs` Worker (D3).
8. Keep zone Bot Fight + optional WAF; flight-query rules become belt-and-suspenders.
9. Nice-to-have after cutover: FlexSearch UI, plugin registry explorer React island, richer Note/Button MDX components (hub JSX currently stripped to prose).

## Phase 2 — `apps/www` (clawql.com)

1. Scaffold Astro (TS + Tailwind v4) alongside or in-place behind a preview project.
2. Port routes: `/`, `/signup`, `/pricing`, `/about`, industry/GTM landings, benchmarks, legal.
3. Preserve Cloudflare Pages `functions` middleware behavior (Link headers, markdown negotiation) or Astro equivalents.
4. Keep FormSubmit / Supabase Auth / Stripe Checkout CTAs; redirect success into `cloud.clawql.com`.
5. Preview deploy → DNS cutover → delete Next build for www.

## Phase 3 — cleanup

- CI: Lighthouse / Playwright smoke targets Astro preview servers.
- Docs: update deploy scripts (`scripts/deploy/deploy-docs-to-cloudflare.sh`), READMEs, case studies that assume OpenNext.
- Remove `@opennextjs/cloudflare` from docs when unused.
- Optionally rename `apps/docs-astro` → `apps/docs` after Next tree is deleted.

## Success criteria

- [x] No production HTML for `docs.clawql.com` served by Next App Router / OpenNext RSC (Astro Pages via proxy Worker; native Pages domain still preferred).
- [ ] No production HTML for `clawql.com` served by Next App Router / OpenNext RSC.
- [ ] Signup still reaches managed console session on `cloud.clawql.com`.
- [ ] Docs SEO (sitemap, canonicals) and agent discovery files still published.
- [ ] Observability: no return of `_rsc`-dominated public traffic cliffs on Free plan.

## Rollback

Keep prior Cloudflare projects / Worker versions attachable for ~1 release. DNS flip back if Astro preview fails SEO or signup handoff checks.
