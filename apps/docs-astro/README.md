# ClawQL docs (Astro)

Static Astro rebuild of **[docs.clawql.com](https://docs.clawql.com)** per [ADR 0018](../../docs/adr/0018-public-sites-astro-console-next.md).

**No Next.js / OpenNext / RSC flight URLs** — `output: 'static'` for Cloudflare Pages (or any static host).

Until DNS cutover, production may still point at [`apps/docs`](../docs/) (Next Worker). This package is the cutover target. **Pass 0 / pass 9:** do not grow long-lived duplicate prose in both trees — edit `apps/docs` (or `docs/`) and re-import; retire the Next Worker docs app after Astro cutover, not this package.

**D2 (Pages preview ready):**

- Prebuild order: skills index → `import-from-next` → `generate-agent-markdown` (from Astro content; no dependency on Next’s gitignored `agent-markdown.json`) → `generate-well-known` (discovery + `_headers` + `link-header.ts`).
- `scripts/generate-well-known.mjs` regenerates discovery into `public/` on every prebuild (**gitignored** — no committed drift). Also regenerates `functions/link-header.ts` and `public/_headers` so Link targets stay identical.
- Pages Functions: `functions/[[path]].ts` for `Accept: text/markdown` only (`.md` / static discovery pass through to ASSETS). `functions/api/v1.ts` returns the x402 **402** probe. No root `_middleware` — static assets are excluded via `public/_routes.json` so CSS/JS/images do not burn Functions quota.
- Not published on Astro (Worker leftovers): `oauth-authorization-server`, `openid-configuration` (issuer ≠ docs origin), `ucp` (missing services). Kept: `oauth-protected-resource`.
- Preview deploy: `.github/workflows/deploy-docs-astro-pages.yml` → project **`clawql-docs-astro`** (does **not** attach `docs.clawql.com`).
- CI: `npm run assert:dist` resolves every Link target under `dist/` and checks markdown pass-through rules.

`/api/health` is a **docs-site availability probe**, not a health check of the ClawQL gateway.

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
npm run build         # prebuild + astro build + sitemap.xml alias → dist/
npm run assert:dist   # CI discovery / Link / pass-through checks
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
