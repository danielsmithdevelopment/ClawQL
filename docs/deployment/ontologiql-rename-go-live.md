# Ontologiql Public Rename Go-Live Checklist (T41b)

Ordered cutover runbook for switching the public website (`ontologiql.com`), documentation (`docs.ontologiql.com`), console (`cloud.ontologiql.com`), and transactional mailboxes from `clawql.com` to `ontologiql.com`.

Do **not** merge the public website/docs cutover PR (#1925) or enable redirects until every prerequisite step below is verified.

> **Already merged on `main`:** PR A (#1928 — console screens, manifest, emails, payments/Stripe display names, auth defaults, CLI help, and `product-identity.ts` live-address wiring) is already merged on `main` and no longer waits for DNS or logos.

## Order of operations

### 1. DNS live (Part E item 8a)

- Configure DNS records for:
  - `ontologiql.com` (and `www.ontologiql.com`) -> marketing site (Cloudflare Pages / GitHub Pages)
  - `docs.ontologiql.com` -> docs site (`clawql-docs-astro.pages.dev` custom domain or `workers/clawql-docs-pages-proxy`)
  - `cloud.ontologiql.com` -> managed console ingress
- Keep `clawql.com`, `www.clawql.com`, `docs.clawql.com`, and `cloud.clawql.com` DNS active so page-by-page redirects continue serving existing links.
- Verify resolution from an external resolver:

```bash
dig +short ontologiql.com docs.ontologiql.com cloud.ontologiql.com
```

### 2. TLS certificates live

- Confirm valid TLS certificates are issued and active on `https://ontologiql.com`, `https://docs.ontologiql.com`, and `https://cloud.ontologiql.com`:

```bash
for host in ontologiql.com docs.ontologiql.com cloud.ontologiql.com; do
  curl -fsSI "https://${host}/" | head -n 5
done
```

### 3. Mailboxes live (`hello@` and `noreply@ontologiql.com`)

- Provision `hello@ontologiql.com` (inbound support/contact) and `noreply@ontologiql.com` (outbound transactional email via Resend / configured provider).
- Verify SPF, DKIM, and DMARC DNS records for `ontologiql.com`.
- Send a test message to `hello@ontologiql.com` and verify receipt, and send a dry-run/test invite email from `noreply@ontologiql.com` and verify DMARC pass.

### 4. Final logos and `clawql-mcp@8.0.0` published (Part E items 8b, 8c)

- Drop Daniel's final Ontologiql brand assets into the existing asset slots under `apps/dashboard/public/`, `apps/www/public/`, and `apps/docs-astro/public/`.
- Publish `clawql-mcp@8.0.0` (which ships the `ontologiql` bin alias alongside `clawql`) to npm and verify:

```bash
npx -p clawql-mcp@8.0.0 ontologiql --version
```

### 5. Merge PR B (#1925)

1. Merge **PR B** (#1925, `cursor/t41b-ontologiql-name-0e26` — `apps/www`, `apps/docs-astro`, `docs/**`, `product-identity.ts` live URL/email flip to `ontologiql.com`, and flag-gated redirects).
2. Wait for the `apps/www` and `apps/docs-astro` deploy workflows to finish. Note that all host redirects stay **OFF by default** (`CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS` unset / `"false"`), so both old and new hosts serve cleanly during verification.
3. Smoke-check the new hosts before flipping redirects:

```bash
curl -fsSI https://ontologiql.com/
curl -fsSI https://docs.ontologiql.com/getting-started/ontologiql-runner
curl -fsSI https://cloud.ontologiql.com/login
```

### 6. Turn on page-by-page redirects (308)

Cloudflare Pages `_redirects` files do **not** support whole-domain redirects. Enable host-level redirects via the Worker / Pages Function environment variable and/or Cloudflare Redirect Rules:

1. **Marketing site (`clawql.com` and `www.clawql.com` -> `https://ontologiql.com`)**:
   - Set `CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS=true` in the Cloudflare Pages project environment for `apps/www` (read by `apps/www/functions/_middleware.ts` via `legacyWwwHostRedirectResponse()`), **or** create a Cloudflare Redirect Rule on zone `clawql.com`:
     - When: `(http.host eq "clawql.com" or http.host eq "www.clawql.com")`
     - Then: Dynamic `308` redirect to `concat("https://ontologiql.com", http.request.uri.path)` with **Preserve query string** enabled.
2. **Docs site (`docs.clawql.com` -> `https://docs.ontologiql.com`)**:
   - Set `CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS = "true"` in `workers/clawql-docs-pages-proxy/wrangler.toml` (and redeploy the worker) and/or in the Cloudflare Pages project environment for `clawql-docs-astro` (read by `apps/docs-astro/functions/[[path]].ts`), **or** create a Cloudflare Redirect Rule on zone `clawql.com`:
     - When: `(http.host eq "docs.clawql.com")`
     - Then: Dynamic `308` redirect to `concat("https://docs.ontologiql.com", http.request.uri.path)` with **Preserve query string** enabled.
3. **Console (`cloud.clawql.com` -> `https://cloud.ontologiql.com`)**:
   - Already handled in `apps/dashboard/src/lib/managed/legacy-cloud-host.ts` (308 for known console pages, 410 Gone for `/api/*` and `/mcp` so keys never traverse a redirect).

### 7. Verify redirects and rollback plan

Verify page-by-page 308 redirects preserve path and query string:

```bash
curl -sSI "https://clawql.com/pricing/?plan=hosted" | grep -iE '^(HTTP/|location:)'
curl -sSI "https://www.clawql.com/security" | grep -iE '^(HTTP/|location:)'
curl -sSI "https://docs.clawql.com/getting-started/cloud?tab=1" | grep -iE '^(HTTP/|location:)'
```

**Rollback:** Set `CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS=false` (or disable the Cloudflare Redirect Rule) to immediately restore serving on `clawql.com` and `docs.clawql.com` without redeploying static builds.
