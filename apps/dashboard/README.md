# ClawQL dashboard

Small Next.js app (TypeScript + [shadcn/ui](https://ui.shadcn.com), same product console as managed **`cloud.ontologiql.com`**) with **Provider secrets** and **Custom sources** panels for local Desktop mode. Marketing on [clawql.com](https://clawql.com) stays Tailwind Plus (`apps/www`). Do not add Catalyst here — [ADR 0012](../../docs/adr/0012-console-typescript-shadcn.md). Provider secrets configure bundled vendor API keys (GitHub, Slack, Paperless, IDP hops, HITL tokens). Custom sources add OpenAPI/Discovery/GraphQL/gRPC/MCP/CLI integrations from URL — same as `clawql sources add`. In cluster mode, the dashboard writes **`secret/clawql/providers`**, syncs **`Secret/clawql-provider-env`**, and restarts **`clawql-mcp-http`** ([#242](https://github.com/danielsmithdevelopment/ClawQL/issues/242)).

An advanced **`.env.example`** catalog (`EnvForm`) remains in the codebase for full env editing when `CLAWQL_DASHBOARD_VAULT_PATH=clawql/dotenv`.

## Run locally

```bash
cd apps/dashboard
npm install
npm run dev
```

Open [http://localhost:3040](http://localhost:3040).

### ClawQL Desktop (macOS)

Package the same UI as a native app — local provider secrets + Agent Chat:

```bash
make desktop-dev      # from repo root
make desktop-dist-mac # build .dmg
```

See [`desktop/README.md`](../desktop/README.md) and [`docs/design/clawql-desktop-macos.md`](../../docs/design/clawql-desktop-macos.md).

### Agent Chat + OpenClaw (local)

The **Agent Chat** panel calls `POST /api/agent/chat` (JSON) or **`POST /api/agent/chat/stream`** (SSE when `CLAWQL_DASHBOARD_CHAT_STREAM=1`, default), which proxy to **`CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL`** when set. OpenClaw itself is the **`openclaw` CLI** (WebSocket gateway + `openclaw agent`); it does **not** ship an HTTP `POST /v1/chat` endpoint, so this repo includes a tiny bridge.

1. **Install and configure OpenClaw** (model/API keys): see [`docs/openclaw/using-openclaw-with-clawql.md`](../../docs/openclaw/using-openclaw-with-clawql.md). Default agent id is usually **`main`** (`openclaw agents list`).
2. **Start the bridge** (terminal 1):

   ```bash
   cd apps/dashboard
   npm run openclaw:chat-bridge
   ```

   Default URL printed: **`http://127.0.0.1:8787/v1/chat`**. Override port with **`OPENCLAW_CHAT_BRIDGE_PORT`**. Override agent with **`CLAWQL_OPENCLAW_AGENT_ID`** (default **`main`**).

3. **Run the dashboard with the env var** (terminal 2):

   ```bash
   cd apps/dashboard
   CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL=http://127.0.0.1:8787/v1/chat npm run dev
   ```

4. Open **Agent Chat** in the UI; messages go to `openclaw agent --local` per request. **Chat history** is written under **`$CLAWQL_OBSIDIAN_VAULT_PATH/Dashboard/chats/`** (default **`~/.ClawQL/Dashboard/chats/`**) so you can reopen threads and continue with the same **`threadId`** for OpenClaw.

**Full docs:** [`docs/dashboard/agent-chat.md`](../../docs/dashboard/agent-chat.md) — API, SSE, vault schema, agent JSON contract, Helm, troubleshooting.

### Vault layout (dashboard data)

```
~/.ClawQL/                          # CLAWQL_OBSIDIAN_VAULT_PATH (default)
  Memory/                           # memory_ingest / memory_recall notes
  memory.db                         # hybrid recall sidecar
  Dashboard/
    chats/
      index.json                    # thread list
      threads/
        <storageKey>/                  # digits only (thread id is thread-<storageKey>)
          meta.json                 # title, createdAt, updatedAt
          messages.jsonl            # conversation (one JSON object per line)
          activity.jsonl            # per-thread API events
    logs/
      agent-chat.jsonl              # cross-thread chat API log
```

Existing browser **localStorage** chats are **imported once** into the vault on first load when the vault index is empty.

| Variable                                                            | Purpose                                                                                                                                                                                                    |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL`                                | Full URL to POST chat JSON (use bridge URL above for local dev).                                                                                                                                           |
| `CLAWQL_DASHBOARD_CHAT_STREAM`                                      | Set to `0` to disable SSE streaming (default **on**). Bridge stream endpoint: `/v1/chat/stream`.                                                                                                           |
| `CLAWQL_OBSIDIAN_VAULT_PATH`                                        | Obsidian vault root for dashboard chat persistence (default **`~/.ClawQL`**). Chats live under **`Dashboard/chats/`**; API logs under **`Dashboard/logs/`**. Same path as ClawQL MCP **`memory_*`** tools. |
| `CLAWQL_CONSOLE_SURFACE`                                            | `self-hosted` (default) or **`managed`** / `cloud` for **cloud.ontologiql.com**. Same shadcn app; managed mode is for Supabase session (not a second UI kit).                                                  |
| `NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE`                                | Browser-visible twin of `CLAWQL_CONSOLE_SURFACE` (set to `managed` / `cloud` for Cloud).                                                                                                                   |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY`        | Managed Auth (Supabase). Required in production. Outside production, unset → Acme fixture session.                                                                                                         |
| `CLAWQL_MANAGED_AUTH_MOCK`                                          | Force the fixture session (`1` / `true`), including in production when Supabase is unset.                                                                                                                  |
| `CLAWQL_MANAGED_DATA_SOURCE`                                        | `auto` (default), `live`, or `fixture`. `auto` prefers live keys/usage/review when useful, else Acme fixtures.                                                                                             |
| `CLAWQL_MANAGED_ORG_ID` / `NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID`       | Org id for live usage (`getOrgUnifiedSpendSummary`) and key scoping. When set, durable stores under `CLAWQL_HOME` are partitioned at `orgs/<orgId>/` (CC1).                                                |
| `CLAWQL_MANAGED_MULTI_TENANT`                                       | Set to `1` for shared-home multi-tenant cloud without a single deploy org id — same `orgs/<orgId>/` partition; missing orgId fails closed.                                                                 |
| `CLAWQL_MANAGED_TENANT_ID` / `NEXT_PUBLIC_CLAWQL_MANAGED_TENANT_ID` | Optional actor tenant for unified spend.                                                                                                                                                                   |
| `CLAWQL_HOME`                                                       | Home dir for IssuedApiKeyStore + pending review files (default `./.clawql` under the dashboard cwd). Multi-tenant: `$CLAWQL_HOME/orgs/<orgId>/…`. The **production dashboard Docker image** sets **`CLAWQL_HOME=/app/.clawql`** (see `apps/dashboard/Dockerfile`) so runtime data lives on a writable path under `/app` for the non-root `1000:1000` user. |
| `CLAWQL_API_KEYS_PATH`                                              | Optional override for the issued API keys JSON path (single-tenant only; ignored when multi-tenant partition is on).                                                                                       |
| `CLAWQL_STRIPE_CUSTOMER_ID` / `STRIPE_CUSTOMER_ID`                  | Stripe customer for managed **Open Stripe portal** (`POST /api/managed/billing/portal`).                                                                                                                   |

## Managed console (`cloud.ontologiql.com`)

Same Next app, light shell + navy sidebar matching the Cloud mockups ([ADR 0012](../../docs/adr/0012-console-typescript-shadcn.md)).

```bash
cd apps/dashboard
CLAWQL_CONSOLE_SURFACE=managed CLAWQL_MANAGED_AUTH_MOCK=1 npm run dev
```

Open [http://localhost:3040](http://localhost:3040). Launch nav covers **Home**, **Review**, **Memory**, **Connections & keys**, **Audit**, **Team**, **Usage & billing**, **Settings**, **Profile**. **Gateway**, **Automations**, **Sessions**, and **Skills** stay off the sidebar until inventory backends exist (direct URLs still work).

**Honesty (fixtures removed / empty states):** production/`live` no longer seeds Acme/Northwind/4242 demo data on those pages. That is **not** the same as every surface having a durable store. **Agent Chat** and **Sessions** read the org session journal and are in launch nav, with an honest empty state for a new org. **Skills** loads via `/api/managed/skills` with honest empty UI and stays **nav-hidden** like Gateway/Automations. **Memory** is in launch nav with read-only list/search over org-scoped `$CLAWQL_HOME/…/Memory/` vault notes (empty org → empty explorer; upload BFF deferred). **Settings** stays in nav (empty shell + saved `settings.json` when present). Hard-coded empty live payloads (`Effect.succeed(empty)`) remain until durable stores land — say **fixtures removed / empty states**, not “wired to a live store.”

**Live BFF (real backends today):** `/api/managed/keys`, `/api/managed/usage`, `/api/managed/review`, `/api/managed/connections`, `/api/managed/memory` (vault note list/search), `/api/managed/billing/portal` with Effect backends and fixture fallback. Keys issue against `IssuedApiKeyStore`; usage uses `getOrgUnifiedSpendSummary` (Payment tab shows **Managed in Stripe** + Customer Portal when the org is billed/Stripe-linked — no invented card digits); Review lists pending executions + source proposals; Connections maps `sources.json` + pending proposals; Memory reads org `Memory/*.md`; billing portal opens Stripe when `CLAWQL_STRIPE_CUSTOMER_ID` is set.
| `OPENCLAW_CHAT_BRIDGE_PORT` | Bridge listen port (default **8787**). |
| `CLAWQL_OPENCLAW_AGENT_ID` | `openclaw agent --agent` id (default **main**). |
| `OPENCLAW_AGENT_TIMEOUT_SEC` | Per-message CLI timeout in seconds (default **120**). |

**OpenRouter:** add **`OPENROUTER_API_KEY`** to repo **`.env`** (the bridge loads repo-root `.env` for unset keys) **or** run **`openclaw models auth paste-token --provider openrouter`**. Then set a default OpenRouter-backed model (**`openclaw models list --all --provider openrouter`** then **`openclaw models set …`**) so inference is not still pinned to **`openai/*`** (see **`docs/openclaw/using-openclaw-with-clawql.md`** §5.6).

**Kubernetes / Rancher:** do not rely on `.env` in the image — set **`dashboard.openclawChatUrl`** in Helm so the Deployment gets **`CLAWQL_DASHBOARD_OPENCLAW_CHAT_URL`**, or leave it empty when **`openclaw.chatBridge.enabled`** (default) auto-wires to the OpenClaw sidecar (`http://<release>-openclaw.<ns>.svc.cluster.local:8787/v1/chat`). Start from **`manifests/charts/clawql-mcp/values-rancher.example.yaml`** and **`docs/deployment/helm.md`**.

Dev and production builds use **webpack** (`--webpack`) so file tracing stays predictable inside the ClawQL monorepo; `next.config.mjs` sets `outputFileTracingRoot` to the repo root when multiple lockfiles are present.

Regenerate the catalog from `.env.example` anytime:

```bash
npm run catalog
```

## Server environment (API safety)

In local dev (`npm run dev`), Kubernetes sync defaults to **enabled** unless explicitly turned off with
`CLAWQL_DASHBOARD_ALLOW_K8S_SYNC=0`. In production (`npm run build && npm run start`), it stays **off** unless
`CLAWQL_DASHBOARD_ALLOW_K8S_SYNC=1` is set. Enable it only on a trusted machine that already has **`kubectl`** access.

| Variable                                       | Purpose                                                                                                                                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAWQL_DASHBOARD_ALLOW_K8S_SYNC`              | Must be **`1`** for `GET /api/k8s/secret-env` (Vault prefill) and `POST /api/k8s/sync-secret` (Vault save + rollout).                                                      |
| `CLAWQL_DASHBOARD_SYNC_TOKEN`                  | **Required** for k8s sync routes. Clients must send `Authorization: Bearer <same value>` (fail closed when unset).                                                         |
| `KUBE_CONTEXT`                                 | Optional; passed to kubectl as `--context`.                                                                                                                                |
| `CLAWQL_DASHBOARD_K8S_NAMESPACE`               | Default namespace (default **`clawql`**).                                                                                                                                  |
| `CLAWQL_DASHBOARD_K8S_SECRET_NAME`             | Form field default only (legacy label retained in API route names).                                                                                                        |
| `CLAWQL_DASHBOARD_K8S_DEPLOYMENT`              | Default Deployment (default **`clawql-mcp-http`**).                                                                                                                        |
| `CLAWQL_DASHBOARD_VAULT_NAMESPACE`             | Vault pod namespace used for `kubectl exec` (default **`clawql`**).                                                                                                        |
| `CLAWQL_DASHBOARD_VAULT_POD`                   | Vault pod name (default **`clawql-hashicorpvault-0`**).                                                                                                                    |
| `CLAWQL_DASHBOARD_VAULT_ADDR`                  | Vault address used inside pod exec (default **`http://127.0.0.1:8200`**).                                                                                                  |
| `CLAWQL_DASHBOARD_VAULT_MOUNT`                 | Vault KV mount (default **`secret`**).                                                                                                                                     |
| `CLAWQL_DASHBOARD_VAULT_PATH`                  | Vault logical path (default **`clawql/providers`** — provider API keys; use **`clawql/dotenv`** for full `.env` mirror).                                                   |
| `CLAWQL_DASHBOARD_VAULT_TOKEN` / `VAULT_TOKEN` | Vault token used for read/write (defaults to **`root`** in local dev Vault chart mode).                                                                                    |
| `VAULT_KUBERNETES_ROLE`                        | Cluster console deploy checklist: Vault Kubernetes auth role for org connection secrets. Set with `VAULT_ADDR`. Local runs may keep `VAULT_TOKEN` when this role is unset. |

Source of truth is Vault KV. If ESO syncs Vault values into Kubernetes Secrets, ESO reconciliation continues on its configured **`refreshInterval`** after dashboard writes.

### Optional public defaults (names only)

These are embedded at **build time** for the form’s initial namespace/secret/deployment fields (not secrets):

- `NEXT_PUBLIC_CLAWQL_DASHBOARD_K8S_NAMESPACE`
- `NEXT_PUBLIC_CLAWQL_DASHBOARD_K8S_SECRET_NAME`
- `NEXT_PUBLIC_CLAWQL_DASHBOARD_K8S_DEPLOYMENT`

## Unit tests (Agent Chat + bridge)

```bash
cd apps/dashboard
npm run test          # vitest (libs) + node:test (bridge enrich scripts)
npm run test:unit     # vitest only
npm run test:scripts  # openclaw-chat-enrich + reply-from-json
```

Covers upstream normalization, vault message parsing, SSE parsing, bridge session enrichment (Paperless/Stirling/Onyx/vault citations), and multi-turn session scoping. CI runs `npm run test --prefix apps/dashboard` after root vitest.

**Playwright (UI):** `e2e/agent-chat.spec.ts` includes mocked-API tests that assert tool steps, Paperless cards, and citations render (SSE + JSON paths). Requires dev server on port 3040 (`npm run dev`) or `CLAWQL_DASHBOARD_E2E=1` for production build on 3041.

```bash
cd apps/dashboard
npx playwright test e2e/agent-chat.spec.ts
```

## End-to-end tests (real Kubernetes)

Integration tests drive the **browser UI**, call the Next.js API (no mocks), and use **`kubectl`** for cluster lifecycle checks.

**Requirements:** working cluster context (`kubectl` on `PATH`), image pull for `registry.k8s.io/pause:3.9`, and Playwright Chromium installed once via `npx playwright install chromium`.

```bash
cd apps/dashboard
npm install
npx playwright install chromium
CLAWQL_DASHBOARD_E2E=1 npm run test:e2e
```

Optional overrides: `CLAWQL_DASHBOARD_E2E_NAMESPACE`, `CLAWQL_DASHBOARD_E2E_DEPLOYMENT`, `CLAWQL_DASHBOARD_E2E_SECRET_NAME`, `KUBE_CONTEXT`.

Without `CLAWQL_DASHBOARD_E2E=1`, the spec is **skipped** (no dev server started).

When `CLAWQL_DASHBOARD_E2E=1`, Playwright runs **`npm run build` + `next start`** on **port 3041** (with `CLAWQL_DASHBOARD_ALLOW_K8S_SYNC=1`) so it does not fight `.next/dev/lock` from a separate `npm run dev` on **3040**.

## Behavior

- The form **loads current Vault KV values** for catalog keys on load and after successful save.
- **Save** sends only **diffs** vs that snapshot: changed non-empty keys are written, and cleared keys are removed from Vault. Then **`kubectl rollout restart`** runs so pods pick up changes.
- Sensitive catalog keys use a **password** field with an **eye** toggle to reveal locally.
- Supports pasting a full `.env` blob into any field; matching keys auto-populate in one shot.
- **High privilege**: do not expose this app to the internet without authentication and network controls.
