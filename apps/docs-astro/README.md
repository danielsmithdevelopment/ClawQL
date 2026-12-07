# ClawQL docs (Astro)

Static Astro rebuild of **[docs.clawql.com](https://docs.clawql.com)** per [ADR 0018](../../docs/adr/0018-public-sites-astro-console-next.md).

**No Next.js / OpenNext / RSC flight URLs** — `output: 'static'` for Cloudflare Pages (or any static host).

Production hostname already serves this package (via Pages + edge proxy). Canonical content lives under `src/content/docs/` — **prebuild does not read `apps/docs`**. Keep OpenNext Worker `clawql-docs` deployed for rollback until D3 retires the Next tree from the repo.

**Build pipeline:**

- Prebuild order: `generate-agent-skills-index` (from repo `skills/product`) → `generate-agent-markdown` (from `src/content/docs`) → `generate-well-known` (discovery + `_headers` + `link-header.ts`).
- `scripts/generate-well-known.mjs` regenerates discovery into `public/` on every prebuild (**gitignored** — no committed drift). Also regenerates `functions/link-header.ts` and `public/_headers` so Link targets stay identical.
- Pages Functions: `functions/[[path]].ts` for `Accept: text/markdown` only (`.md` / static discovery pass through to ASSETS). `functions/api/v1.ts` returns the x402 **402** probe. No root `_middleware` — static assets are excluded via `public/_routes.json` so CSS/JS/images do not burn Pages Functions quota (the edge proxy still sees every request until a native Pages domain exists).
- Not published on Astro (Worker leftovers): `oauth-authorization-server`, `openid-configuration` (issuer ≠ docs origin), `ucp` (missing services). Kept: `oauth-protected-resource`.
- Deploy: `.github/workflows/deploy-docs-astro-pages.yml` → project **`clawql-docs-astro`**; hostname attach via `scripts/deploy/deploy-docs-pages-proxy.sh` (or `ensure-docs-clawql-pages-domain.sh` when Zone DNS Edit exists).
- CI: `npm run assert:dist` resolves every Link target under `dist/` and checks markdown pass-through rules.

`/api/health` is a **docs-site availability probe**, not a health check of the ClawQL gateway.

## Dev

```bash
cd apps/docs-astro
npm install
npm run generate:well-known
npm run dev
```

Open [http://localhost:4321](http://localhost:4321).

Optional one-shot refresh from the Next tree (legacy; not part of prebuild):

```bash
npm run import:next
```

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

## Content

Authoritative MDX is **`src/content/docs/**/*.mdx`** (committed) plus `src/lib/nav.generated.json`. Edit those (or `docs/` sources and re-sync into Astro) — do not rely on `import-from-next` in CI.

## Related

- [Migration plan](../../docs/website/public-sites-astro-migration.md)
- Rollback to OpenNext: see migration doc § Rollback
