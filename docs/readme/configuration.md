# ClawQL Configuration

This page summarizes how ClawQL selects specs, loads auth, and enables optional tools.

## Feature tiers (architecture diagram)

![ClawQL Feature Tiers — Core, Memory/Documents (default-on, opt-out), Sandbox/Automation/Ouroboros (default-off, opt-in)](images/clawql-feature-tiers.png)

ClawQL groups capabilities into three bands. This matches the **layer diagram** above (**ClawQL Core** vs default-on opt-out vs default-off opt-in). As of 8.0, **Ouroboros** tools (`ouroboros_*` / `clawql_think`) live in the **default-off, opt-in** band via **`clawql-harness`** — no additive agent-loop proof yet, demoted (not purged). The diagram is revised when new modules ship (for example future **`clawql-web3`**); the sections below remain authoritative for env and registration behavior.

### ClawQL Core (always on — no opt-out)

**There is no env or Helm toggle for Core.** The diagram places **`search`**, **`execute`**, **`audit`**, **`cache`**, **`skills_list`**, and **`skills_get`** in this band together:

- **`search`**, **`execute`** — OpenAPI / Discovery discovery and execution; optional **native GraphQL** / **gRPC** merged into the same index from env (**`CLAWQL_GRAPHQL_*`**, **`CLAWQL_GRPC_SOURCES`**) and/or the **bundled GraphQL-only** provider **`linear`** ([ADR 0002](../adr/0002-multi-protocol-supergraph.md), **`providers/README.md`**). **`search`** also ranks installed **skills** alongside operations.
- **`skills_list`**, **`skills_get`** — lightweight skill index and full skill body by `skillId` (ProviderPlugin / StandaloneSkillPlugin; handoff skill pack default-on).
- **`audit`** — in-process event ring buffer ([#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)); tune **`CLAWQL_AUDIT_MAX_ENTRIES`** only. **Prometheus:** **`clawql_audit_*`** aggregates on **`GET /metrics`** (default on; **`CLAWQL_ENABLE_HTTP_METRICS=0`** omits the route). **Loki:** optional **`CLAWQL_LOKI_PUSH_URL`** (+ **`CLAWQL_LOKI_BEARER_TOKEN`** / **`CLAWQL_LOKI_TENANT_ID`**) pushes each **`append`** as JSON. Not durable — use **`memory_ingest`** for persisted trails.
- **`cache`** — in-process LRU key/value ([#75](https://github.com/danielsmithdevelopment/ClawQL/issues/75)); tune **`CLAWQL_CACHE_MAX_*`** only. Not persisted — use **`memory_ingest`** / **`memory_recall`** for vault-backed state.

### Default on — opt out

Unset means **on**. Set **`0`**, **`false`**, or **`no`** to hide tools or shrink merges:

| Band                 | MCP tools                                                                                                                                                                                                               | Env to opt out                                                                                                                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ClawQL Memory**    | **`memory_ingest`**, **`memory_recall`**                                                                                                                                                                                | **`CLAWQL_ENABLE_MEMORY=0`**                                                                                                                                                                                                                                              |
| **ClawQL Documents** | **`ingest_external_knowledge`**; **`knowledge_search_onyx`** when also **`CLAWQL_ENABLE_ONYX=1`**; optional **`run_idp_pipeline`**, **`inspect_pdf`**, **`classify_document`**, **`extract_document`** (separate flags) | **`CLAWQL_ENABLE_DOCUMENTS=0`** (drops **docling**, **tika**, **gotenberg**, **paperless**, **stirling**, **onyx**, **nextcloud**, **coneshare** from **`all-providers`**; hides document MCP tools). Explicit **`CLAWQL_BUNDLED_PROVIDERS=…`** can still list those ids. |

### Bundled OpenAPI catalog (available — opt in)

Specs under **`providers/`** ship in the package/image but are **not** loaded until selected:

| Mechanism | Example                                                                                            |
| --------- | -------------------------------------------------------------------------------------------------- |
| Instance  | **`CLAWQL_INSTANCE_SPEC={"providers":{"pack":"default"}}`** or **`enabled: ["github"]`**           |
| Env       | **`CLAWQL_PROVIDER=default`**, **`all-providers`**, **`google`**, **`aws`**, or a single vendor id |
| Helm      | **`providers.pack`** (chart default **`none`**)                                                    |

**Fresh install** with no provider selection: **empty** catalog (native GraphQL/gRPC only when configured). Curated pack **`default`** = Cloudflare, GitHub, Slack, Linear, Notion, Onyx. **`CLAWQL_ENABLE_GOOGLE|AWS|CLOUDFLARE`** are deprecated for stack selection.

### Default off — opt in

Set **`1`** / **`true`** / **`yes`** where noted:

| Band                  | MCP tools                                                  | Flags / prerequisites                                                                                                                                                                                                                                                           |
| --------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ClawQL Sandbox**    | **`sandbox_exec`**                                         | **`CLAWQL_ENABLE_SANDBOX=1`** registers the tool. Then **`CLAWQL_SANDBOX_BACKEND`**: omit = bridge; **`auto`** = Seatbelt → Docker → bridge; or pin **`bridge`** \| **`macos-seatbelt`** \| **`docker`** ([#207](https://github.com/danielsmithdevelopment/ClawQL/issues/207)). |
| **ClawQL Automation** | **`schedule`**, **`notify`**, **`workflow`**, **`argocd`** | **`CLAWQL_ENABLE_SCHEDULE=1`**, **`CLAWQL_ENABLE_NOTIFY=1`**, **`CLAWQL_ENABLE_WORKFLOW=1`**, **`CLAWQL_ENABLE_ARGO_CD=1`** (Argo Workflows ≥ 3.4.0 / Argo CD CRDs; namespace allowlists required)                                                                              |

> **Removed in 8.0:** `codegraph_*` / `CLAWQL_ENABLE_CODEGRAPH` (Track B retest tied vs grep) — see [purge inventory](../releases/8.0.0-purge-inventory-spec-v0.1.md) and [post-8.0 CodeGraph backlog](../backlog/post-8.0-codegraph-revisit.md).

**ClawQL Ouroboros (opt-in, 8.0 demotion):** **`clawql_think`**, **`ouroboros_create_seed_from_document`**, **`ouroboros_run_evolutionary_loop`**, **`ouroboros_get_lineage_status`**, **`ouroboros_measure_drift`** register via **`clawql-harness`** (`createOuroborosHarnessPlugin` / `makeHarnessLayer`) only when **`CLAWQL_ENABLE_OUROBOROS_TOOLS=1`** or instance/tier `ouroboros.enabled: true` — default **off**; no additive agent-loop proof yet. Server-side Ouroboros capability lifecycle and the `clawql-ouroboros` / `clawql-harness` packages stay regardless. Optional Postgres: **`CLAWQL_OUROBOROS_DATABASE_URL`**. Langfuse eval: **`CLAWQL_ENABLE_LANGFUSE_EVAL=1`** (nested under the harness gate above). **`CLAWQL_ENABLE_OUROBOROS`** (old name) is **deleted** — not resurrected as the gate; **`CLAWQL_ENABLE_OUROBOROS_TOOLS`** is the new one.

**`workflow`** — durable **Argo Workflows** pipelines (template-ref **`submit`**, **`wait`**, **`get`**, **`logs`**, suspend/resume, cron, artifacts). Implemented in **`clawql-automation`** / **`AutomationPlugin`**. Helm: **`enableWorkflow: true`** + **`workflow.namespaceAllowlist`**. Operator guide: [`docs/mcp/workflow-tool.md`](../mcp/workflow-tool.md).

**`argocd`** — observe/sync **Argo CD Applications** via Kubernetes CRD API. **`CLAWQL_ENABLE_ARGO_CD=1`** + namespace allowlist. Helm: **`argocd.enabled`**. Operator guide: [`docs/mcp/argocd-tool.md`](../mcp/argocd-tool.md).

**`knowledge_search_onyx`** — **`CLAWQL_ENABLE_ONYX=1`** plus **Documents** still enabled (documents off hides the tool regardless).

**IDP MCP tools (documents on, each opt-in):** **`convert_document`** (`CLAWQL_ENABLE_ANYDOC=1`), **`inspect_pdf`** (`CLAWQL_ENABLE_PDF_INSPECTOR=1`), **`run_idp_pipeline`** (`CLAWQL_ENABLE_IDP_PIPELINE=1`), **`classify_document`** (`CLAWQL_ENABLE_IDP_CLASSIFIER=1`), **`extract_document`** (`CLAWQL_ENABLE_LANGEXTRACT=1`). See [`docs/providers/anydoc-onboarding.md`](../providers/anydoc-onboarding.md), [`docs/providers/pdf-inspector-onboarding.md`](../providers/pdf-inspector-onboarding.md), [`docs/mcp/idp-pipeline-runner.md`](../mcp/idp-pipeline-runner.md), [`docs/runbooks/fine-tuned-classifier.md`](../runbooks/fine-tuned-classifier.md), [`docs/providers/langextract-onboarding.md`](../providers/langextract-onboarding.md).

### Diagram vs. this build

**Core** matches the diagram: **`search`**, **`execute`**, **`audit`**, **`cache`** — always on, **no opt-out** (no **`CLAWQL_ENABLE_*`** for Core).

## Spec Selection Precedence

ClawQL resolves specs in two stages:

1. Multi-spec merge mode
2. Single-spec mode

### Stage 1: Multi-spec merge (checked in order)

1. `CLAWQL_SPEC_PATHS`
2. `CLAWQL_BUNDLED_PROVIDERS`
3. Instance `providers` (`CLAWQL_INSTANCE_SPEC.providers.pack` / `.enabled`)
4. `CLAWQL_PROVIDER` (merged pack such as `default`, `google`, `all-providers`, `atlassian`)
5. **Empty** catalog when nothing else is set (native protocols only when configured)

When Stage 1 is active:

- `search` uses one merged operation index
- `execute` runs **REST** per **OpenAPI/Discovery** operation on the owning spec; **native** GraphQL / gRPC operations (from **`CLAWQL_GRAPHQL_*`** / **`CLAWQL_GRPC_SOURCES`**, or from a bundled GraphQL provider such as **`linear`** in the merge) **execute** over HTTP GraphQL or gRPC unary

### Stage 2: Single-spec (first match wins)

1. `CLAWQL_SPEC_PATH`
2. `CLAWQL_SPEC_URL`
3. `CLAWQL_DISCOVERY_URL`
4. `CLAWQL_PROVIDER` (single vendor, e.g. `cloudflare`, or bundled GraphQL-only **`linear`**)

## High-Value Environment Variables

### Spec and provider selection

- `CLAWQL_SPEC_PATH`
- `CLAWQL_SPEC_PATHS`
- `CLAWQL_SPEC_URL`
- `CLAWQL_DISCOVERY_URL`
- `CLAWQL_PROVIDER`
- `CLAWQL_BUNDLED_PROVIDERS`
- `CLAWQL_INSTANCE_SPEC` / `CLAWQL_INSTANCE_SPEC_FILE` — includes **`providers`** (preferred) and plugin toggles
- **`CLAWQL_GRAPHQL_URL`** — connect a **custom** GraphQL HTTP provider (advanced). Optional **`CLAWQL_GRAPHQL_NAME`**, **`CLAWQL_GRAPHQL_HEADERS`**, **`CLAWQL_GRAPHQL_SCHEMA_PATH`** / **`CLAWQL_GRAPHQL_INTROSPECTION_PATH`** when upstream introspection is blocked. For **bundled** providers (e.g. **Linear**), use **`CLAWQL_PROVIDER=linear`** or instance `providers.enabled` instead — ClawQL routes internally. When set **without** a provider pack/env, only that custom provider loads.
- **`CLAWQL_GRAPHQL_SOURCES`** — JSON array of custom GraphQL providers `{ name, endpoint, headers?, schemaPath?, introspectionPath? }`. Combined with **`CLAWQL_GRAPHQL_URL`** when both are set. Missing disk paths are logged and ignored. Known endpoints (e.g. Linear) auto-route to bundled providers. See `.env.example` and **`docs/mcp/mcp-tools.md`**.
- **`CLAWQL_GRPC_SOURCES`** — JSON array of custom gRPC providers `{ name, endpoint, protoPath, insecure? }`. Entries with missing **`protoPath`** are skipped. See `.env.example` and **`docs/adr/0002-multi-protocol-supergraph.md`**.

#### Provider connection pitfalls

| Situation                                                                   | What happens                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Want **Linear**                                                             | Set **`CLAWQL_PROVIDER=linear`** + **`LINEAR_API_KEY`** — no **`CLAWQL_GRAPHQL_*`** needed |
| **`CLAWQL_GRAPHQL_SOURCES`** with a bad **`schemaPath`** for Linear         | Auto-routes to bundled **linear**; bad path ignored                                        |
| **`CLAWQL_GRAPHQL_SOURCES`** with a bad **`schemaPath`** for an unknown API | Path ignored; HTTP introspection attempted                                                 |
| Custom provider env set but provider unreachable                            | Clear startup error — does not silently load unrelated providers                           |
| No provider env set                                                         | Default stack loads (Cloudflare, GitHub, Slack, Linear, Notion, Onyx)                      |

ClawQL picks the best internal connection per provider (**gRPC → GraphQL → OpenAPI**). Users only need **`search`** and **`execute`**.

### Auth

- `CLAWQL_PROVIDER_AUTH_JSON` (preferred for merged providers)
- `CLAWQL_GITHUB_TOKEN`
- `CLAWQL_CLOUDFLARE_API_TOKEN`
- `CLAWQL_GOOGLE_ACCESS_TOKEN`
- `LINEAR_API_KEY` / `CLAWQL_LINEAR_API_KEY` (merged **`specLabel`** **`linear`** — raw key in **`Authorization`**, not **`Bearer`**)
- `CLAWQL_BEARER_TOKEN` (scoped fallback)

### Vault memory

- `CLAWQL_OBSIDIAN_VAULT_PATH`
- `CLAWQL_MEMORY_RECALL_LIMIT`
- `CLAWQL_MEMORY_RECALL_MAX_DEPTH`
- `CLAWQL_MEMORY_RECALL_MIN_SCORE`
- `CLAWQL_MEMORY_DB`, `CLAWQL_MEMORY_DB_PATH`

### Optional tool flags

See **[Feature tiers](#feature-tiers-architecture-diagram)** first. Quick list:

- **Default on, opt out:** `CLAWQL_ENABLE_MEMORY`, `CLAWQL_ENABLE_DOCUMENTS` — set `0` / `false` / `no` to hide tools or trim default **`all-providers`** (documents).
- **Default off, opt in:** `CLAWQL_ENABLE_SCHEDULE`, `CLAWQL_ENABLE_NOTIFY`, `CLAWQL_ENABLE_WORKFLOW`, `CLAWQL_ENABLE_ONYX`, `CLAWQL_ENABLE_LANGFUSE_EVAL`, `CLAWQL_ENABLE_OUROBOROS_TOOLS` (8.0 demotion — `ouroboros_*` / `clawql_think`, or instance/tier `ouroboros.enabled: true`), `CLAWQL_ENABLE_OBSERVABILITY` (operator LGTM+ query/apply — not agent-loop reasoning).
- **Deleted, not resurrected:** `CLAWQL_ENABLE_OUROBOROS` (old name) — the new gate is `CLAWQL_ENABLE_OUROBOROS_TOOLS` above.

## `.env` loading and canonical `CLAWQL_*` names

On startup, **`clawql-mcp`** / **`clawql-mcp-http`** import **`src/load-env.ts`**, which loads **dotenv** from:

1. **`<packageRoot>/.env`** — next to the installed package’s `dist/` (the npm package root),
2. **`process.cwd()/.env`** — with **`override: true`** so values from the current working directory win when both files define the same key.

That lets you keep **`CLAWQL_*`** (and tokens) in a repo or project **`.env`** for local runs and Cursor MCP **without** pasting secrets into **`mcp.json`**. Only variables consumed by the server process apply here; the MCP client’s **`url`** for HTTP mode is configured separately (see **`docs/readme/deployment.md`**).

**Use `CLAWQL_*` only** (7.0.0+). Legacy aliases **`API_BASE_URL`**, **`OPENAPI_SPEC_URL`**, **`GOOGLE_DISCOVERY_URL`**, and merged preset **`google-top50`** were removed — use **`CLAWQL_API_BASE_URL`**, **`CLAWQL_SPEC_URL`**, **`CLAWQL_DISCOVERY_URL`**, and **`CLAWQL_PROVIDER=google`**.

**JSON state database.** When **`CLAWQL_STATE_DATABASE_URL`** is set, `readJsonObjectFile`, `writeJsonObjectFileAtomic`, and `updateJsonObject` store an allowlisted path inside **`CLAWQL_HOME`** as a row in `clawql_state`. The row key is the path relative to `CLAWQL_HOME`, plus the home directory, so two homes do not share rows. Unset keeps files. An admin role creates `clawql_state` and owns it. The admin may be `NOSUPERUSER` and `NOBYPASSRLS`. The app login must be `NOSUPERUSER` and `NOBYPASSRLS`, must not own the table, and must not be a member of `clawql_state_system`. Empty-`org_id` rows use **`CLAWQL_STATE_SYSTEM_DATABASE_URL`**. A superuser login is refused. The system role lists store paths through `clawql_list_state_paths`, which returns names only. Paths that are not on the allowlist stay on disk, including remaining secret stores. `org-credits.json` and `agent-sessions.json` are on the allowlist: Postgres mode stores encrypted secret fields with the connection-secret AES-GCM scheme, and the session journal is one row per thread. Copy allowlisted files with `clawql state migrate --from-files` (`--dry-run` reports count and hash; `--home` selects the directory).

## Full References

- Full MCP tool reference and env details: `docs/mcp/mcp-tools.md`
- Memory and vault details: `docs/memory/memory-obsidian.md`
- Hybrid memory backends: `docs/memory/hybrid-memory-backends.md`
- Provider matrix and bundled specs: `providers/README.md`
- Complete environment sample: `.env.example`
