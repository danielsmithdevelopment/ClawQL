# npm publish — `clawql-providers` → `clawql-api` → `clawql-mcp`

**Human order for this wave:** publish **`clawql-providers@0.2.0`**, then **`clawql-api@0.1.0`**, then **`clawql-mcp@8.0.0`**.

Full topological order (all workspace packages) remains [`scripts/release/npm-publish-order.json`](../../scripts/release/npm-publish-order.json). CI [`.github/workflows/npm-publish.yml`](../../.github/workflows/npm-publish.yml) walks that list via [`npm-publish-workspace.mjs`](../../scripts/release/npm-publish-workspace.mjs). This note is the **critical subset** operators must not reorder: providers specs leave the `clawql-mcp` tarball, so registry resolve fails if api/mcp land first.

---

## Why this order

| Package            | In-tree   | npm today (pre-wave) | Depends on providers?                                                   |
| ------------------ | --------- | -------------------- | ----------------------------------------------------------------------- |
| `clawql-providers` | **0.2.0** | **404**              | — (ships staged `providers/` + digests)                                 |
| `clawql-api`       | **0.1.0** | **404**              | exact pin **`clawql-providers@0.2.0`**                                  |
| `clawql-mcp`       | **8.0.0** | **7.2.0**            | exact pin **`clawql-providers@0.2.0`** (no `providers/` in mcp `files`) |

Publishing api or mcp before `clawql-providers@0.2.0` exists on the registry breaks `npm i clawql-mcp` (unresolved dep) or briefly installs a gateway without bundled specs.

Policy: [`clawql-workspace-package-versioning.md`](./clawql-workspace-package-versioning.md). Supply-chain context: [`docs/security/npm-supply-chain.md`](../security/npm-supply-chain.md).

---

## Human gates (before any real publish)

1. **OIDC trusted publishing** configured on npmjs.com for each package name (`clawql-providers`, `clawql-api`, `clawql-mcp`) pointing at this GitHub repo **or** a short-lived **`NPM_TOKEN`** on the workflow / local env.
2. **Do not** publish from a dirty laptop without the same gates as `npm-publish.yml` (OSV + Trivy fs + pack smoke). Prefer tag / `workflow_dispatch`.
3. **Tag gate for gateway:** annotated **`v8.0.0`** matching root `package.json` (see [`v8.0.0-checklist.md`](./v8.0.0-checklist.md)). Tag triggers the full ordered publish workflow.
4. **Confirm versions** before publish:

```bash
node -p "require('./packages/clawql-providers/package.json').version"   # 0.2.0
node -p "require('./packages/clawql-api/package.json').version"         # 0.1.0
node -p "require('./package.json').version"                            # 8.0.0
node -p "require('./packages/clawql-api/package.json').dependencies['clawql-providers']"  # 0.2.0
node -p "require('./package.json').dependencies['clawql-providers']"   # 0.2.0
```

5. **Dist-tag:** first publish leaves `latest` on these versions. Do not retag older mcp (`7.2.0`) after `8.0.0` lands unless rolling back deliberately.

---

## Dry-run (safe — does not upload)

```bash
# 1) Check every version against npm and list what would be published (no registry writes)
node scripts/release/npm-publish-workspace.mjs --dry-run

# 2) Pack the three artifacts (prepack stages providers/ + builds)
npm pack -w clawql-providers --dry-run
npm pack -w clawql-api --dry-run
npm pack --dry-run   # root clawql-mcp

# 3) Optional: write real .tgz locally without publishing
PACK_DIR="$(mktemp -d)"
npm pack -w clawql-providers --pack-destination "$PACK_DIR"
npm pack -w clawql-api --pack-destination "$PACK_DIR"
npm pack --pack-destination "$PACK_DIR"
ls -1 "$PACK_DIR"
# expect three versioned packs: providers 0.2.0, api 0.1.0, mcp 8.0.0
```

Confirm dry-run output includes **`clawql-providers` before `clawql-api` before `clawql-mcp`** (providers is row 2 of `packages[]`; mcp is last).

---

## Ordered publish steps (human / manual)

Only after dry-run + gates. Prefer CI; if manual:

```bash
# A. providers first
npm publish -w clawql-providers --provenance --access public
npm view clawql-providers version   # → 0.2.0

# B. then api (resolves providers@0.2.0 from registry)
npm publish -w clawql-api --provenance --access public
npm view clawql-api version         # → 0.1.0

# C. remaining workspace packages per npm-publish-order.json (or full workflow)
#    … clawql-supabase … clawql-chatgpt-extensions … etc.

# D. clawql-mcp last (root pack from npm pack, then publish that file)
npm pack
npm publish "$(ls -1 clawql-mcp-*.tgz | head -1)" --provenance --access public
npm view clawql-mcp version         # → 8.0.0
```

**CI path (preferred):** merge green → tag `v8.0.0` → watch workflow **npm publish** → confirm `npm view` for all three.

The publish script checks every version against npm first, then stops at the first package that fails. `clawql-mcp` is last, so a stopped run leaves npm users on the previous release. Fix the cause and run it again from the same commit; packages already published from that commit are skipped.

```bash
bash scripts/release/git-release-tag.sh --dry-run   # inspect; then --push when ready
gh run list --workflow "npm publish" --limit 3
```

---

## Clean-install verification (out-of-tree)

After registry has at least providers + api + mcp (and other `clawql-*` deps api/mcp need, or use local pack smoke):

```bash
# Registry path (post-publish)
TMP="$(mktemp -d)"
cd "$TMP"
npm init -y
npm install clawql-providers@0.2.0 clawql-api@0.1.0 clawql-mcp@8.0.0 --no-fund --no-audit
node -e "console.log(require('clawql-providers/package.json').version)"
node -e "console.log(require('clawql-api/package.json').version)"
node -e "console.log(require('clawql-mcp/package.json').version)"
# providers tree must exist under clawql-providers (not under clawql-mcp)
test -d node_modules/clawql-providers/providers || test -d node_modules/clawql-providers/digests
! test -d node_modules/clawql-mcp/providers

# Pre-publish local — critical subset (no registry publish)
# Packs api-wave peers + clawql-mcp; installs providers/api from tarballs; inspects mcp tarball.
# CI: distribution-npm-pack-providers-api-mcp in .github/workflows/ci.yml
bash scripts/dev/test-npm-pack-providers-api-mcp.sh

# Full publish-order pack → clean install (heavier; mcp clawql-* closure ≈ entire order)
bash scripts/dev/test-npm-pack-install.sh
```

### Why CI uses the providers→api subset (not full order every time)

`clawql-api` needs only ~7 workspace packages (merkle, providers, gdp, audit, core, auth, api). `clawql-mcp` depends on nearly every `clawql-*` row in [`npm-publish-order.json`](../../scripts/release/npm-publish-order.json) (~28 packages). Packing and **installing** that full graph is already covered by [`scripts/dev/test-npm-pack-install.sh`](../../scripts/dev/test-npm-pack-install.sh). The subset job still builds once (mcp `dist/` requires it), packs the api-wave via [`pack-workspace-packages.mjs --roots=…`](../../scripts/release/pack-workspace-packages.mjs), packs `clawql-mcp` with `prepack` + `--ignore-scripts` (no second full build), installs **only** the api-wave into an empty temp project, and asserts the mcp tarball ships `bin/` + `dist/` with **no** `providers/` tree and an exact `clawql-providers@0.2.0` pin.

---

## Related checklists

- [`v8.0.0-checklist.md`](./v8.0.0-checklist.md) — gateway tag + ChatGPT live pass
- [`workspace-packages-0.1.0-checklist.md`](./workspace-packages-0.1.0-checklist.md) — first-publish `0.1.0` set (`clawql-providers` is **not** in that set; it is **0.2.0**)
- [`npm-publish-order.json`](../../scripts/release/npm-publish-order.json) — full graph
