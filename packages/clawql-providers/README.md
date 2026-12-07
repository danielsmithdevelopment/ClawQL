# clawql-providers

Digest-pinned view of ClawQL’s bundled OpenAPI / Discovery / Linear SDL tree
(optimization-campaign **D1**).

## What this package owns

- **`digests/providers.lock.json`** — SHA-256 for every _spec source_ under
  repo-root `providers/` (OpenAPI, Discovery, manifests, Linear SDL).
  Markdown (`*.md` / READMEs) is **not** locked so prose edits do not move
  `treeSha256`.
- **Effect `ProvidersDigestService`** — resolve root, build/verify the lock.
- **Staged `providers/` tree** — `prepack` runs `npm run providers:stage-package`,
  which copies the locked tree into this package so `npm publish -w
  clawql-providers` ships the OpenAPI/Discovery sources next to the lock.
  **`clawql-mcp` does not ship `providers/`** in its npm tarball; consumers
  resolve the tree from this package (or `CLAWQL_PROVIDERS_ROOT`).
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

Specs still live at **repo-root `providers/`** until the D1 step 2b git delete.
This package is the **pin + verify + publish** surface: staging copies the
locked tree into `packages/clawql-providers/providers/` (gitignored). Docker
runtime stages copy from a pack extract (`treeSha256`), not a raw git tree
that bypasses the lock.

## Root resolution (D1 hardening + 2b consumer path)

1. **`CLAWQL_PROVIDERS_ROOT`** — install/extract root (or the `providers/` dir
   itself). On resolve, the tree is verified against `digests/providers.lock.json`
   (result cached by lock file mtime+size). See **Verify-on-load** below.
2. Else **`createRequire(…).resolve("clawql-mcp/package.json")`** when that
   install still has `providers/` — prefer clawql-mcp so a hoisted consumer
   `providers/` folder (common in React/Next apps) does not win.
3. Else **`clawql-providers` package root** when it ships a staged `providers/`
   tree (npm install of this package after publish).
4. Else walk upward from this package looking for `providers/`. Candidates
   whose absolute path contains a `node_modules` segment are refused so nested
   install trees cannot win over a monorepo checkout root.

Lock / pack / verify scripts import walk and derived-file rules from this
package only (`scripts/providers/load-digest-api.mjs` → dist or `src/digest.ts`).
Symlinks under `providers/` are verify failures (`kind: "symlink"`).

## Verify-on-load (`CLAWQL_PROVIDERS_ROOT`)

When **`CLAWQL_PROVIDERS_ROOT`** is set, `resolveProvidersRoot()` defaults to
**`verifyOnLoad: true`**: it runs a full `verifyProvidersLock` against the shipped
`digests/providers.lock.json` before returning the root.

- **Cost:** first resolve in a process re-hashes every locked source under
  `providers/` (~126 files / **~92 MB** of OpenAPI + Discovery content;
  see `totalBytes` in the lock — markdown is excluded). Treat cold start as a
  one-time digest pass, not a free path lookup.
- **Caching:** results are cached **in-process** keyed by
  `(providersRoot, lockPath)` and invalidated when the lock file’s **mtime or
  size** changes. Later resolves in the same process are cache hits (no rehash)
  until the lock is replaced or rewritten. The cache does **not** watch the
  providers _tree_: edits to locked files after the first verify stay unnoticed
  until the process restarts or the lock’s mtime/size changes (or
  `clearProvidersVerifyOnLoadCache()` runs).
- **Disable for path-only tests:** `resolveProvidersRoot({ verifyOnLoad: false })`
  or `resolveProvidersRoot(startDir, { verifyOnLoad: false })`. Production and
  pack/extract paths keep verification on.
- **Mismatch:** throws; clear the cache in tests with
  `clearProvidersVerifyOnLoadCache()`.

## Verify

```bash
npm run providers:verify-lock
# or
npm run test -w clawql-providers
```
