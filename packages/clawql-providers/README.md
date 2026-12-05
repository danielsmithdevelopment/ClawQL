# clawql-providers

Digest-pinned view of ClawQL’s bundled OpenAPI / Discovery / Linear SDL tree
(optimization-campaign **D1**).

## What this package owns

- **`digests/providers.lock.json`** — SHA-256 for every _source_ file under
  repo-root `providers/` (OpenAPI, Discovery, manifests, READMEs, Linear SDL).
- **Effect `ProvidersDigestService`** — resolve root, build/verify the lock.
- **CLI scripts** (from the monorepo root):
  - `npm run providers:generate-lock`
  - `npm run providers:verify-lock` (also **CI**: Providers digest lock)
  - `npm run providers:pack-artifact` — verifies the lock first, then packs;
    CI uploads `clawql-providers-sources` (D1 step 2a). Extract with
    `npm run providers:extract-verify-pack` (honors `CLAWQL_PROVIDERS_ROOT`).
    Pin releases on **`treeSha256`** (content digest). `artifactSha256` is
    deterministic on GNU tar+`gzip -n`; otherwise host-dependent.

Derived Omnigraph artifacts (`**/introspection.json`, `**/schema.graphql`
except paths in `VENDORED_SCHEMA_SDL_PATHS`, currently Linear) are **not**
locked and are **not** committed (regenerate with `npm run pregenerate-graphql`).
npm/Docker publish intentionally omit pregenerate — see `providers/README.md`.

## Layout today

Specs still live at **repo-root `providers/`** (and ship inside `clawql-mcp` /
Docker). This package is the **pin + verify** surface; a future release can
extract the packed artifact to `CLAWQL_PROVIDERS_ROOT` without changing callers
that already honor that env var via `resolveProvidersRoot()`.

## Root resolution (D1 hardening)

1. **`CLAWQL_PROVIDERS_ROOT`** — install/extract root (or the `providers/` dir
   itself). On resolve, the tree is verified against `digests/providers.lock.json`
   (result cached by lock file mtime+size).
2. Else **`createRequire(…).resolve("clawql-mcp/package.json")`** — prefer the
   clawql-mcp install root so a hoisted consumer `providers/` folder (common in
   React/Next apps) does not win when `clawql-providers` is nested under that app.
3. Else walk upward from this package looking for `providers/`.

Lock / pack / verify scripts import walk and derived-file rules from this
package only (`scripts/providers/load-digest-api.mjs` → dist or `src/digest.ts`).
Symlinks under `providers/` are verify failures (`kind: "symlink"`).

## Verify

```bash
npm run providers:verify-lock
# or
npm run test -w clawql-providers
```
