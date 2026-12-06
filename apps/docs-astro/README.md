# ClawQL docs (Astro)

Static Astro rebuild of **[docs.clawql.com](https://docs.clawql.com)** per [ADR 0018](../../docs/adr/0018-public-sites-astro-console-next.md).

**No Next.js / OpenNext / RSC flight URLs** — `output: 'static'` for Cloudflare Pages (or any static host).

Until DNS cutover, production may still point at [`apps/docs`](../docs/) (Next Worker). This package is the cutover target. **Pass 0 / pass 9:** do not grow long-lived duplicate prose in both trees — edit `apps/docs` (or `docs/`) and re-import; retire the Next Worker docs app after Astro cutover, not this package.

**D2 (Pages preview ready):**

- Skills dual-write + `scripts/generate-well-known.mjs` emit agent discovery (`agent-card`, `api-catalog`, OAuth/OIDC, MCP server card, `auth.md`, `openapi.json`, `api/health`, …) and copy `agent-markdown.json` from Next `public/`.
- Cloudflare Pages Functions (`functions/[[path]].ts`, `functions/_middleware.ts`) negotiate `Accept: text/markdown` and set Link / content-type headers (same pattern as `apps/www`).
- Preview deploy: `.github/workflows/deploy-docs-astro-pages.yml` and `scripts/deploy/deploy-docs-astro-to-pages.sh` → project **`clawql-docs-astro`**. They do **not** attach `docs.clawql.com`; keep `deploy-docs.yml` / Worker `clawql-docs` until the ops flip.
- CI `Docs Astro build` asserts Functions + discovery files in `dist/`.

## Dev

```bash
cd apps/docs-astro
npm install
npm run import:next   # refresh MDX from apps/docs (optional; also runs on prebuild)
npm run generate:well-known
npm run dev
```

Open [http://localhost:4321](http://localhost:4321).

## Build

```bash
npm run build    # skills index + well-known + import-from-next + astro build → dist/
npm run preview
```

Cloudflare Pages: root `apps/docs-astro`, build `npm run build`, output `dist`, Functions from sibling `functions/`.

Manual preview deploy (requires Cloudflare credentials):

```bash
bash scripts/deploy/deploy-docs-astro-to-pages.sh
```

## Content pipeline

`scripts/import-from-next.mjs` pulls:

- `apps/docs/src/app/**/page.mdx`
- `apps/docs/src/generated/*-body.mdx` (+ plugins + security-training bodies)
- Writes `src/content/docs/**/*.mdx` and `src/lib/nav.generated.json`

Hub JSX (`Note`, `Button`, registry explorers) is stripped to prose for the first cutover. FlexSearch / React islands can land after DNS flip.

## Related

- [Migration plan](../../docs/website/public-sites-astro-migration.md)
- Interim RSC WAF guard on the live Next Worker until cutover
