# Bundled providers

**IDP document stack (8 vendors):** see **[`docs/providers/idp-pipeline.md`](../docs/providers/idp-pipeline.md)** for the full Docling / Tika → … → Coneshare matrix, Helm wiring, and `DEFAULT_IDP_PIPELINE`.

ClawQL ships **optional** on-disk copies of popular API descriptions so cold
start avoids downloading multi‑MB specs. **Native GraphQL / gRPC** upstreams are usually configured with **`CLAWQL_GRAPHQL_SOURCES`** / **`CLAWQL_GRPC_SOURCES`** (see **`.env.example`** and **`docs/adr/0002-multi-protocol-supergraph.md`**). **Linear** is the exception: it is a **bundled GraphQL-only** provider (**`linear`** — SDL under **`providers/linear/`**, same merged presets as OpenAPI vendors).

| `CLAWQL_PROVIDER`                      | Spec file                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `atlassian`                            | `atlassian/jira/openapi.yaml` + `atlassian/bitbucket/openapi.yaml` | Loads both Atlassian specs in one merged operation index (multi-spec mode).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `cloudflare`                           | `cloudflare/openapi.yaml`                                          | Official [Cloudflare API schemas](https://github.com/cloudflare/api-schemas) OpenAPI (large; ~tens of MB).                                                                                                                                                                                                                                                                                                                                                                                     |
| `github`                               | `github/openapi.yaml`                                              | [github/rest-api-description](https://github.com/github/rest-api-description) `api.github.com` bundle (very large; thousands of operations).                                                                                                                                                                                                                                                                                                                                                   |
| `slack`                                | `slack/openapi.json`                                               | Official Web API spec from [api.slack.com/specs](https://api.slack.com/specs) (OpenAPI 2; loader upgrades).                                                                                                                                                                                                                                                                                                                                                                                    |
| `notion`                               | `notion/openapi.json`                                              | Official Notion REST API from [developers.notion.com/openapi.json](https://developers.notion.com/openapi.json). **`NOTION_API_TOKEN`** (Bearer integration secret) + required **`Notion-Version`** header (default **`2022-06-28`** via **`NOTION_VERSION`**). Onboarding: [`docs/providers/notion-onboarding.md`](../docs/providers/notion-onboarding.md).                                                                                                                                      |
| `sentry`                               | `sentry/openapi.json`                                              | Dereferenced public API from [getsentry/sentry-api-schema](https://github.com/getsentry/sentry-api-schema) (`openapi-derefed.json`).                                                                                                                                                                                                                                                                                                                                                           |
| `n8n`                                  | `n8n/openapi.json`                                                 | n8n Public API (bundled JSON; refresh via `npm run fetch-n8n-openapi` against a running instance).                                                                                                                                                                                                                                                                                                                                                                                             |
| `linear`                               | `linear/schema.graphql`                                            | **GraphQL only** (no REST OpenAPI). SDL from Linear’s MIT-licensed SDK repo; refresh via **`npm run fetch-linear-schema`**. Endpoint **`https://api.linear.app/graphql`**. Auth: **`LINEAR_API_KEY`** / **`CLAWQL_LINEAR_API_KEY`** → `Authorization` (raw key). See [`linear/README.md`](linear/README.md).                                                                                                                                                                                   |
| `tika`                                 | `tika/openapi.yaml`                                                | Apache Tika Server: live **`/openapi.json`** when present; otherwise repo ships a **full JAX-RS** OpenAPI for **2.9.x** (no upstream machine spec). **`TIKA_BASE_URL`**. GraphQL artifacts optional ([#125](https://github.com/danielsmithdevelopment/ClawQL/issues/125)).                                                                                                                                                                                                                      |
| `docling`                              | `docling/openapi.yaml`                                             | **Docling Serve v1** — curated layout-aware conversion subset ([#248](https://github.com/danielsmithdevelopment/ClawQL/issues/248)). **`DOCLING_BASE_URL`**, optional **`DOCLING_API_KEY`** → `X-Api-Key`. Onboarding: [`docs/providers/docling-onboarding.md`](../docs/providers/docling-onboarding.md).                                                                                                                                                                                            |
| `gotenberg`                            | `gotenberg/openapi.yaml`                                         | **Full** OpenAPI from **Gotenberg v7.10.0** upstream `docs/openapi.yaml` (pinned when `/openapi.json` missing; **v8** images dropped the repo file — paths still match `/forms/*`). Override pin: **`GOTENBERG_OPENAPI_PIN_URL`**. **`GOTENBERG_BASE_URL`**. GraphQL as for **`tika`** ([#125](https://github.com/danielsmithdevelopment/ClawQL/issues/125)).                                                                                                                                      |
| `paperless`                            | `paperless/openapi.yaml`                                         | Paperless-ngx REST from live **`/api/schema/`** (requires **Paperless-ngx ≥ 2.15**). Auth: **`PAPERLESS_API_TOKEN`** → `Authorization: Token …`. Onboarding: [`docs/providers/paperless-onboarding.md`](../docs/providers/paperless-onboarding.md). GraphQL optional ([#125](https://github.com/danielsmithdevelopment/ClawQL/issues/125)).                                                                                                                                                     |
| `stirling`                             | `stirling/openapi.yaml`                                          | Stirling-PDF: refresh with **`npm run fetch-provider-specs`** and **`STIRLING_BASE_URL`** ( **`/v1/api-docs`** ; optional **`STIRLING_OPENAPI_PATHS`**). **`STIRLING_API_KEY`** → `X-API-KEY`. GraphQL optional ([#125](https://github.com/danielsmithdevelopment/ClawQL/issues/125)).                                                                                                                                                                                                          |
| `onyx`                                 | `onyx/openapi.yaml`                                                | Onyx — full upstream **`/openapi.json`** when **`ONYX_BASE_URL`** is set (optional Bearer **`ONYX_API_TOKEN`**). Large; trim before commit if CI/build regress. Optional MCP **`knowledge_search_onyx`** when **`CLAWQL_ENABLE_ONYX=1`**. See [Onyx API](https://docs.onyx.app/).                                                                                                                                                                                                                 |
| `nextcloud`                            | `nextcloud/openapi.yaml`                                           | Nextcloud WebDAV + OCS subset for IDP storage. **`NEXTCLOUD_BASE_URL`**, **`NEXTCLOUD_USERNAME`**, **`NEXTCLOUD_APP_PASSWORD`** (Basic + `OCS-APIRequest`). Onboarding: [`docs/providers/nextcloud-onboarding.md`](../docs/providers/nextcloud-onboarding.md).                                                                                                                                                                                                                                      |
| `coneshare`                            | `coneshare/openapi.yaml`                                           | ConeShare secure sharing / VDR subset. **`CONESHARE_BASE_URL`**, **`CONESHARE_API_TOKEN`** (JWT Bearer). Webhook: **`POST /idp/coneshare/webhook`** when **`CLAWQL_ENABLE_CONESHARE=1`**. Onboarding: [`docs/providers/coneshare-onboarding.md`](../docs/providers/coneshare-onboarding.md).                                                                                                                                                                                                       |
| `jira`                                 | `atlassian/jira/openapi.yaml`                                      | Jira Cloud REST (alias of single-spec mode; also part of `atlassian` / `all-providers`).                                                                                                                                                                                                                                                                                                                                                                                                       |
| `bitbucket`                            | `atlassian/bitbucket/openapi.yaml`                                 | Bitbucket Cloud REST (alias; also part of `atlassian` / `all-providers`).                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `google`                               | _(merged preset)_                                                  | Bundled **Google Cloud** APIs from the on-disk manifest ([`google-top50-apis.json`](google/google-top50-apis.json); filename is historical). For the same merge without this preset, use **`CLAWQL_BUNDLED_PROVIDERS=google`**. Deprecated alias: **`google-top50`** → `google`.                                                                                                                                                                                                               |
| `aws`                                  | _(merged preset)_                                                  | Bundled **AWS** service OpenAPI specs from [`aws-top50-apis.json`](aws/aws-top50-apis.json) (50 core services: EC2, S3, IAM, Lambda, EKS, …). Auth: **SigV4** via **`AWS_ACCESS_KEY_ID`** / **`AWS_SECRET_ACCESS_KEY`** (+ optional session token and region). See [`docs/providers/aws-apis-lookup.md`](../docs/providers/aws-apis-lookup.md).                                                                                                                                                  |
| `all-providers`                        | _(merged preset)_                                                  | **Explicit opt-in:** literally every `BUNDLED_PROVIDERS` vendor plus Google top-50 and AWS top-50. Only **`CLAWQL_ENABLE_DOCUMENTS=0`** trims the document/IDP stack. Not the no-config default.                                                                                                                                                                                                                                                                                                |
| `default` / `default-providers`        | _(merged preset)_                                                  | Curated pack: Cloudflare, GitHub, Slack, Linear, Notion, Onyx. **Not** auto-loaded — set `providers.pack: "default"` or `CLAWQL_PROVIDER=default`.                                                                                                                                                                                                                                                                                                                                         |
| **`CLAWQL_BUNDLED_PROVIDERS=`** _ids…_ | _(ad hoc merge)_                                                   | Comma/semicolon/newline-separated `BUNDLED_PROVIDERS` keys and/or **`google`** / **`aws`**. Custom subset without using a preset.                                                                                                                                                                                                                                                                                                                                                                |

Compatibility aliases for merged groups: `atlassian` = Jira + Bitbucket together; **`google-top50`** = **`google`** (deprecated).

**Google API catalog (all services):** The repo includes a snapshot of Google’s public [Discovery directory](https://www.googleapis.com/discovery/v1/apis) as `google/discovery-directory.json` and a slim index `google/google-apis-lookup.json` (id → `discoveryRestUrl`, docs link, `preferred`). Refresh with `npm run fetch-google-discovery-directory` (also runs at the end of `npm run fetch-provider-specs`). Details: [`docs/providers/google-apis-lookup.md`](../docs/providers/google-apis-lookup.md).

**Google “top 50” offline bundle:** Pinned Discovery JSON (and optional `introspection.json` / `schema.graphql`) for common GCP services — under [`google/apis/`](google/apis/README.md). Manifest: `google/google-top50-apis.json`. Refresh: `npm run fetch-google-top50` then `npm run build && npm run pregenerate-google-top50-graphql`, or `npm run refresh-google-top50`.

**AWS “top 50” offline bundle:** Pinned OpenAPI YAML (APIs.guru / aws2openapi) for 50 common AWS services — under [`aws/apis/`](aws/apis/README.md). Manifest: `aws/aws-top50-apis.json`. Catalog: `aws/aws-apis-lookup.json`. Refresh: `npm run refresh-aws-top50`. Details: [`docs/providers/aws-apis-lookup.md`](../docs/providers/aws-apis-lookup.md).

**No-config default:** when no provider selection is set, ClawQL loads **no** bundled OpenAPI catalog (native GraphQL/gRPC only when configured). Opt in with **`CLAWQL_INSTANCE_SPEC.providers`** (`pack` / `enabled`), **`CLAWQL_PROVIDER=default|all-providers|…`**, or **`CLAWQL_BUNDLED_PROVIDERS`**. For live **`execute`** calls, set per-vendor credentials — see **`src/auth-headers.ts`**.

**All-providers** is the full framework bundle. **`CLAWQL_BUNDLED_PROVIDERS=…`** or **`CLAWQL_PROVIDER=default`** pick explicit subsets without writing paths (or use **`CLAWQL_SPEC_PATHS`**).

**Precedence (multi-spec):** `CLAWQL_SPEC_PATHS` → **`CLAWQL_BUNDLED_PROVIDERS`** → **`CLAWQL_PROVIDER`** (merged pack) → instance **`providers`** → **empty** when nothing else is set.

**Precedence (single-spec):** `CLAWQL_SPEC_PATH` / `CLAWQL_SPEC_URL` / `CLAWQL_DISCOVERY_URL` override **`CLAWQL_PROVIDER`** for a **single** bundled id (`cloudflare`, `jira`, …). For **one** Google API file only, use **`CLAWQL_SPEC_PATH`** (e.g. `providers/google/apis/container-v1/discovery.json`) or **`CLAWQL_DISCOVERY_URL`** — there is no standalone **`CLAWQL_PROVIDER`** for Google beyond merged **`google`**.

**Local-first:** Bundled specs are read from disk first; the remote fallback URL is
only used if the file is missing **and** `CLAWQL_BUNDLED_OFFLINE` is not set (`1` /
`true` = never fetch; fail fast if the file is absent).

**Pregenerated GraphQL:** MCP loads `introspection.json` from disk at startup when
present (`CLAWQL_INTROSPECTION_PATH` or the bundled path for your provider). The
GraphQL proxy still builds executable resolvers from the same OpenAPI on startup
(there is no separate “skip build” path today).

**D1 — derived GraphQL is not committed:** `**/introspection.json` and
`**/schema.graphql` (except Linear’s vendored `providers/linear/schema.graphql`)
are gitignored. Regenerate locally with `npm run pregenerate-graphql` (and
`npm run pregenerate-google-top50-graphql` for the Google top-50 bundle).

**Deliberate publish/Docker choice:** `npm pack`, `prepack-clawql-mcp.mjs`, and
`docker/Dockerfile` do **not** run `pregenerate-graphql`. Shipped images and
tarballs contain OpenAPI/Discovery (+ Linear SDL) only. Runtime builds the
GraphQL proxy schema from OpenAPI; missing introspection only skips a startup
cache preload (first GraphQL `execute` may introspect live). Accept that cost
until S4 / first-execute measurements justify baking Omnigraph into the image.

Source OpenAPI/Discovery files are digest-pinned via **`clawql-providers`**
(`npm run providers:generate-lock` / `npm run providers:verify-lock` — also a CI
job; `npm run providers:pack-artifact` verifies then packs; pin releases on
**`treeSha256`**; `npm run providers:stage-package` copies the locked tree into
the publishable package). Docker images install the pack extract into
`/app/providers`. Override the tree with **`CLAWQL_PROVIDERS_ROOT`** (when set,
`resolveProvidersRoot` verify-on-loads against `providers.lock.json` — first
resolve rehashes ~92 MB of locked specs; later resolves in-process are cached
until the lock’s mtime/size change, and do **not** notice tree edits alone;
markdown under `providers/` is not locked; see
`packages/clawql-providers/README.md`).
Cold-start board: **`npm run benchmark:s4-providers-cold-start`**.

**D1 step 2b:** consumer path (pack → Docker, stage → npm `clawql-providers`)
lands before deleting locked specs from git. Markdown under `providers/` stays.

## Refresh bundled files

From the repo root (needs network):

```bash
npm run fetch-provider-specs
```

**n8n** is not included in that script (the bundled spec is served inside Swagger UI, not as a static URL). With a running n8n instance and the public API enabled, run:

```bash
N8N_BASE_URL=http://127.0.0.1:5678 npm run fetch-n8n-openapi
```

**Paperless, Stirling, Tika, Gotenberg, Onyx:** the script loads **repo-root `.env`** / **`.env.local`** first, then for any base URL still unset uses **`http://*.localhost`** defaults aligned with `manifests/charts/clawql-mcp/values-docker-desktop.yaml` (opt out: **`CLAWQL_FETCH_PROVIDER_SPECS_LOCALHOST_DEFAULTS=0`**). To skip all self-hosted fetches (public `TARGETS` only): **`CLAWQL_FETCH_PROVIDER_SPECS_SKIP_SELF_HOSTED=1`**.

- **`PAPERLESS_BASE_URL`** — fetches `/api/schema/` into `providers/paperless/openapi.yaml` (**Paperless-ngx ≥ 2.15**; optional **`PAPERLESS_API_TOKEN`** / **`CLAWQL_PAPERLESS_API_TOKEN`** as **`Authorization: Token …`**)
- **`STIRLING_BASE_URL`** — fetches OpenAPI from **`/v1/api-docs`** then **`/v3/api-docs`** into `providers/stirling/openapi.yaml` (override order with comma-separated **`STIRLING_OPENAPI_PATHS`**). Optional **`STIRLING_API_KEY`** / **`CLAWQL_STIRLING_API_KEY`** as **`X-API-KEY`** when the docs endpoint requires auth; for **`stirling.localhost`** / **`127.0.0.1`** the script falls back to the chart dev key **`clawql-local-stirling-dev`** when the env key is unset
- **`TIKA_BASE_URL`** / **`GOTENBERG_BASE_URL`** — tries `/openapi.json` (or yaml/swagger) when the server exposes one; otherwise **Tika** keeps the committed **full JAX-RS** spec and **Gotenberg** downloads the pinned upstream **`docs/openapi.yaml`** (override with **`GOTENBERG_OPENAPI_PIN_URL`**)
- **`ONYX_BASE_URL`** — tries `/openapi.json` then `/openapi.yaml` at the API root (optional **`ONYX_API_TOKEN`** / **`CLAWQL_ONYX_API_TOKEN`** as Bearer) into `providers/onyx/openapi.yaml`. Upstream specs can be **very large**; trim before committing if build/CI regress.
- **`nextcloud`** / **`coneshare`** / **`docling`** — curated IDP subsets are **committed in-repo** (`providers/nextcloud/openapi.yaml`, `providers/coneshare/openapi.yaml`, `providers/docling/openapi.yaml`); set base URL env vars for **`execute`** only (no fetch target today).

**Kubernetes / Docker Desktop:** document services are usually **ClusterIP** (e.g. `clawql-mcp-http-stirling:8080` inside the namespace). From your laptop, **`http://127.0.0.1:8080` only works** with **`kubectl port-forward`**, or use **`http://stirling.localhost`** (and the other `*.localhost` hosts) once Istio **VirtualServices** / ingress are applied (`make local-k8s-up`). Pods in the same namespace can use in-cluster DNS directly (no port-forward).

## Pregenerate GraphQL artifacts

After specs exist and TypeScript is built, optional introspection + SDL for faster
MCP field resolution:

```bash
npm run build
npm run fetch-provider-specs
npm run pregenerate-graphql
```

Writes `introspection.json` and `schema.graphql` next to each bundled spec (**local
only** — not committed; see D1 note above). Large or imperfect specs (e.g. **Jira**)
may fail **`@omnigraph/openapi`**; **Google GKE** usually succeeds. The **full
Cloudflare** OpenAPI from [api-schemas](https://github.com/cloudflare/api-schemas)
is very large and may still hit **Omnigraph / json-machete** edge cases during
pregenerate even after spec normalization — that’s OK: `search` uses the full
OpenAPI, and `execute` can use **REST fallback** when GraphQL isn’t available.
Upstream: [GraphQL Mesh](https://the-guild.dev/graphql/mesh/docs/handlers/openapi)
/ [`ardatan/graphql-mesh`](https://github.com/ardatan/graphql-mesh).

Override path explicitly:

- `CLAWQL_INTROSPECTION_PATH` — JSON from `introspectionFromSchema` (same shape as standard introspection query root).
