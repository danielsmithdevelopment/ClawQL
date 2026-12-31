# Repository scripts

Operational and maintenance scripts live under grouped subdirectories. Prefer **`package.json`** `scripts` entries (e.g. `npm run fetch-provider-specs`, `npm run workflow:gcp-multi`) so paths stay stable.

| Directory        | Purpose |
| ---------------- | ------- |
| **`deploy/`**    | Cloud Run (`deploy-cloud-run.sh`), Kustomize overlays (`deploy-k8s.sh`), docs site → Cloudflare Worker (`deploy-docs-to-cloudflare.sh`). |
| **`kubernetes/`** | Local desktop k8s bootstrap — Docker Desktop or Rancher Desktop (`local-k8s-docker-desktop.sh`; **Istio ambient + Gateway/VirtualService + heavy observability on by default**; `CLAWQL_LOCAL_K8S_ISTIO=sidecar` for legacy sidecars; `CLAWQL_LOCAL_K8S_ISTIO=0` to skip mesh), MCP delete, Kyverno/Helm UI checks (`test-helm-ui-templates.sh`), Secret sync for local MCP (`k8s-docker-desktop-set-mcp-auth.sh`; `k8s-docker-desktop-set-github-token.sh` is a deprecated alias). |
| **`providers/`** | Download / normalize vendor specs (`fetch-*.mjs`) and pregenerate bundled GraphQL (`pregenerate-*.ts`). |
| **`workflows/`** | Benchmarks, smoke tests, multi-provider MCP harnesses, and markdown/json report helpers. |
| **`release/`**   | Git tag helpers aligned with npm releases (`git-release-tag.sh`, `git-backfill-npm-release-tags.sh`). |
| **`dev/`**       | Ad hoc developer utilities (e.g. `grpc-memory-recall.mjs`, `assert-lighthouse-scores.mjs`, GitHub repo description patcher). |
| **`docs-checks/`** | Checks the built website and docs site: links (`check-links.mjs`), commands (`check-commands.mjs`, needs Docker and a built checkout), claims (`check-page-claims.mjs`) and other hosts that a website page contacts (`check-outside-hosts.mjs`, needs Chrome). Problems waiting for a page fix are in `known-issues.json`. A new problem fails, and so does a fixed one that is still listed. CI: `public-page-checks.yml`. |
| **`ops/`**       | Operator drills (e.g. `$CLAWQL_HOME` backup/restore into scratch + integrity checks: `backup-restore-drill.sh`). |

Shell scripts that need the repo root compute it from their own path and `cd` there where required, so you can invoke them from any working directory.
