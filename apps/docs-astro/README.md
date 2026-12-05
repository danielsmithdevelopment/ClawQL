# ClawQL docs (Astro)

Static Astro rebuild of **[docs.clawql.com](https://docs.clawql.com)** per [ADR 0018](../../docs/adr/0018-public-sites-astro-console-next.md).

**No Next.js / OpenNext / RSC flight URLs** — `output: 'static'` for Cloudflare Pages (or any static host).

Until DNS cutover, production may still point at [`apps/docs`](../docs/) (Next Worker). This package is the cutover target. **Pass 0 / pass 9:** do not grow long-lived duplicate prose in both trees — edit `apps/docs` (or `docs/`) and re-import; retire the Next Worker docs app after Astro cutover, not this package.

**Cutover prep (D2):** `apps/docs/scripts/generate-agent-skills-index.mjs` dual-writes `skills/product` (and `index.json`) into this app’s `public/.well-known/agent-skills/`. `scripts/generate-well-known.mjs` also writes `agent-card.json`, `acp.json`, and `api-catalog` so DNS cutover does not drop agent discovery (those are Next route handlers today). Security scan history is dual-written by `scripts/ci/publish-security-scan-history.mjs`. CI runs `npm run build` here when `apps/docs-astro/**` (or Next docs) changes and asserts the discovery files in `dist/`.

## Dev

```bash
cd apps/docs-astro
npm install
npm run import:next   # refresh MDX from apps/docs (optional; also runs on prebuild)
npm run dev
```

Open [http://localhost:4321](http://localhost:4321).

## Build

```bash
npm run build    # import-from-next + astro build → dist/
npm run preview
```

Cloudflare Pages: root `apps/docs-astro`, build `npm run build`, output `dist`.

## Content pipeline

`scripts/import-from-next.mjs` pulls:

- `apps/docs/src/app/**/page.mdx`
- `apps/docs/src/generated/*-body.mdx` (+ plugins + security-training bodies)
- Writes `src/content/docs/**/*.mdx` and `src/lib/nav.generated.json`

Hub JSX (`Note`, `Button`, registry explorers) is stripped to prose for the first cutover. FlexSearch / React islands can land after DNS flip.

## Related

- [Migration plan](../../docs/website/public-sites-astro-migration.md)
- Interim RSC WAF guard on the live Next Worker until cutover
