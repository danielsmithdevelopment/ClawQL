# clawql-providers

Digest-pinned view of ClawQL’s bundled OpenAPI / Discovery / Linear SDL tree
(optimization-campaign **D1**).

## What this package owns

- **`digests/providers.lock.json`** — SHA-256 for every _source_ file under
  repo-root `providers/` (OpenAPI, Discovery, manifests, READMEs, Linear SDL).
- **Effect `ProvidersDigestService`** — resolve root, build/verify the lock.
- **CLI scripts** (from the monorepo root):
  - `npm run providers:generate-lock`
  - `npm run providers:verify-lock`
  - `npm run providers:pack-artifact` — tarball of source providers + printed
    tree digest (for release / offline install pins).

Derived Omnigraph artifacts (`**/introspection.json`, `**/schema.graphql`
except `providers/linear/schema.graphql`) are **not** locked and are **not**
committed (regenerate with `npm run pregenerate-graphql`).

## Layout today

Specs still live at **repo-root `providers/`** (and ship inside `clawql-mcp` /
Docker). This package is the **pin + verify** surface; a future release can
extract the packed artifact to `CLAWQL_PROVIDERS_ROOT` without changing callers
that already honor that env var via `resolveProvidersRoot()`.

## Verify

```bash
npm run providers:verify-lock
# or
npm run test -w clawql-providers
```
