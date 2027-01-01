# Changelog

## [8.0.0] - Unreleased

Semver-**major** on the Agentic Gateway line: **empty-by-default bundled provider catalog**, **`ProviderPlugin` hard break** (no legacy bridge), skills-unified search + Agent Seer scenarios, enforcement opt-in, Managed Edge Gateway / enterprise control plane, payments + Effect hardening, **Effect v4.0.0** cutover, `clawql-web` / `clawql-data` / MCP UI, **`clawql-observability`** LGTM+/Faro, audit/TEE wedge, **`clawql-network`** / **`clawql-analytics`**, meta-ontology + ExtractBench, **Streams celld**, **Fast Decision** / capability lifecycle, inference gateway ladder, operation-risk + execute pause/resume, toolkits + self-serve Stripe, repo layout (`apps/` / `manifests/`), Learn/docs wave for 8.0, workspace **`0.1.0`** first-publish policy, OpenBench B-7, and personal-agent / Protocol Fabric work since **`v7.2.0`**. Release notes: **[`RELEASE_NOTES_v8.0.0.md`](docs/release/RELEASE_NOTES_v8.0.0.md)**. Announcement drafts: **[`docs/announcements/announcement-drafts-v8.0.0.md`](docs/announcements/announcement-drafts-v8.0.0.md)**. Checklist: **[`docs/release/v8.0.0-checklist.md`](docs/release/v8.0.0-checklist.md)**. Inventory (as of 2026-10-03): **~1878 commits**, **~262 merge PRs** after `v7.2.0`.

### Breaking

- **Process WORM on by default (durable local).** Hash-chained local WORM defaults to **sqlite** under `$CLAWQL_HOME/worm/clawql-worm.sqlite` (not an in-memory ring). Set `CLAWQL_WORM_LOCAL=memory` only for tests (startup warns). Set `CLAWQL_WORM_ENABLED=0` to disable (writes a final `WORM_DISABLED` entry when a trail was active).
- **`CLAWQL_TIER=regulated`.** Refuses to start with WORM disabled, and refuses `CLAWQL_WORM_LOCAL=memory` or `CLAWQL_WORM_REMOTE=memory`. Remote Object Lock (`CLAWQL_WORM_REMOTE=s3`) is required for the regulated profile.
- **Agent `audit` tool vs WORM.** MCP `audit.clear` empties only the agent-facing in-memory view; it never truncates the hash-chained WORM trail.
- **Bundled providers opt-in (default empty).** Fresh install with no `CLAWQL_PROVIDER` / `CLAWQL_BUNDLED_PROVIDERS` / `CLAWQL_SPEC_*` / instance `providers` loads **no** OpenAPI catalog (native GraphQL/gRPC only when configured). **7.x** auto-loaded pack **`default`** (Cloudflare, GitHub, Slack, Linear, Notion, Onyx). **Migration:** `CLAWQL_PROVIDER=default` or `CLAWQL_INSTANCE_SPEC={"providers":{"pack":"default"}}`. Helm: set `providers.pack: default` (chart default is **`none`**). Boot logs `BREAKING (8.0.0)` when the catalog is empty. See [`docs/plugins/bundled-providers.md`](docs/plugins/bundled-providers.md).
- **Plugin interface hard break ([#999](https://github.com/danielsmithdevelopment/ClawQL/pull/999)).** Phase-2 `Plugin` / `onRegister` / `beforeCallTool` and `legacyPluginToProviderPlugin` are **removed**. Install only `ProviderPlugin` / `StandaloneSkillPlugin`. Rewrite out-of-tree plugins — **no soft landing**. Guide: [`docs/getting-started/migrate-to-8.0.md`](docs/getting-started/migrate-to-8.0.md). Spec: [`docs/design/clawql-core-plugin-architecture.md`](docs/design/clawql-core-plugin-architecture.md).
- **Tool-scope enforcement default off.** Bare install does not install a blocking enforcement provider. Opt in (e.g. `CLAWQL_PANGUARD_PROXY_PLUGIN=1` + `CLAWQL_PANGUARD_IN_PROCESS=1`). Boot **SECURITY WARNING** if none active unless `CLAWQL_ALLOW_NO_ENFORCEMENT=1`.
- **`CLAWQL_ENABLE_GOOGLE` / `CLAWQL_ENABLE_AWS` / `CLAWQL_ENABLE_CLOUDFLARE` no longer select the provider stack.** Use `providers.pack` / `providers.enabled` or `CLAWQL_PROVIDER`.
- **Horizontal `CLAWQL_ENABLE_*` ignored without `CLAWQL_INSTANCE_SPEC`.** Composition uses `CLAWQL_TIER` (default **`standard`**). Helm still maps `enable*` → instance JSON. Put toggles in `CLAWQL_INSTANCE_SPEC` or set `CLAWQL_TIER`. Boot warns when legacy ENABLE flags are set without instance JSON.
- **Workspace Effect-only public APIs** (`clawql-auth`, `clawql-payments`): sync/Promise façades removed for deep importers of workspace packages (not a separate npm surface for most `clawql-mcp` consumers).
- **Product surface purge ([#1184](https://github.com/danielsmithdevelopment/ClawQL/pull/1184), [#1186](https://github.com/danielsmithdevelopment/ClawQL/pull/1186), [#1193](https://github.com/danielsmithdevelopment/ClawQL/pull/1193)).** **PageIndex** (`pageindex_*`, hybrid PageIndex recall) and **CodeGraph / Graphify** (`codegraph_*`, `clawql-codegraph`, hybrid code-graph recall, `#808` flywheel) are **removed**. Also removed: `CLAWQL_MEMORY_RECALL_HYBRID` master switch; `CLAWQL_MEMORY_VAULT_RANKER=bm25` (idf-only). Default document pipeline is **Docling-only** (Tika/Gotenberg/Stirling opt-in). Agent-facing `ouroboros_*` / `clawql_think` default **off** (`CLAWQL_ENABLE_OUROBOROS_TOOLS=1` to restore). Inventory: [`docs/releases/8.0.0-purge-inventory-spec-v0.1.md`](docs/releases/8.0.0-purge-inventory-spec-v0.1.md). Guide: [`docs/getting-started/migrate-to-8.0.md`](docs/getting-started/migrate-to-8.0.md).

### Migration (7.2.0 → 8.0.0)

```bash
export CLAWQL_PROVIDER=default
# or
export CLAWQL_INSTANCE_SPEC='{"providers":{"pack":"default"}}'

npm install clawql-mcp@8.0.0

helm upgrade --install clawql ./manifests/charts/clawql-mcp \
  --set image.tag=8.0.0 \
  --set providers.pack=default
```

### Security

- **Hosted chart can refuse connections past Cloudflare.** `dashboard.managed.cloudflareIngress.allowlist` limits the console and gateway Ingress to Cloudflare's addresses, so nobody can reach them directly and invent the client address that the limits use. Off by default, because the Ingress controller has to see real addresses first. Self-hosted installs do not change. See [Accept only Cloudflare at the Ingress](docs/deployment/ontologiql-dns-and-cloudflare.md#6-accept-only-cloudflare-at-the-ingress).
- **Authenticated Origin Pulls for the hosted chart.** With `dashboard.managed.cloudflareIngress.originPull`, the console and gateway Ingress accept only connections that show our own client certificate, which only our Cloudflare zones have. Off by default. A check mode shows in the log whether Cloudflare sends the certificate, before anybody is refused. Steps: [Authenticated Origin Pulls](docs/deployment/ontologiql-dns-and-cloudflare.md#7-authenticated-origin-pulls).
- **Bun CBOR WORM hash collapse (critical).** On the Bun production image, `cbor.encodeCanonical` emitted only the CBOR map header, so default CBOR seal hashes covered almost none of an entry’s content (window: at least 2026-11-24 / #1508 through fix `9c7988c0f` on 2026-11-28). Effect: content tampering could go undetected; appends could fail with `UNIQUE worm_entries.hash` when field counts matched. Fix: hand-written `encodeCanonicalCbor` (Node-byte-compatible). Assess existing chains with `GET /chain/verify?mode=assess-broken-era`, then append a `WORM_HASH_DIALECT_REPAIRED` marker so earlier entries are never shown as verified. Advisory: [`docs/security/advisories/2026-11-28-bun-cbor-worm-hash-collapse.md`](docs/security/advisories/2026-11-28-bun-cbor-worm-hash-collapse.md).
- **SQLite WORM append lock (Q2/Q3).** Tip read + seal + insert now share one `BEGIN IMMEDIATE` transaction (`appendSealedFromTip`), so MCP / CLI / inference processes sharing one SQLite file cannot mint the same `chain_index`. Idempotent retry uses SQLite `errcode` (constraint) and requires matching `entry_json`, not a message regex.
- **A lost database connection no longer ends the gateway.** When Postgres closes a connection, the query that used it fails, and the next one gets a new connection. The gateway also starts while the WORM database is down and tries again every 30 seconds. Until then the detailed health answer says `degraded` and that WORM is not running yet. With `CLAWQL_TIER=regulated` or `CLAWQL_WORM_REQUIRED=1` it still refuses to start.
- **Regulated NetworkPolicy public egress (P1).** Replaced open `0.0.0.0/0` on TCP 80/443 with `networkPolicy.defaultDeny.publicEgressCidrs` (TCP 443 only). Empty list fails render under `pluginTiers.tier=regulated`. Kind K4 asserts `1.1.1.1:443` is blocked. **Breaking for non-regulated charts that enable `networkPolicy.defaultDeny`:** public HTTPS is no longer implied — set `publicEgressCidrs` or only DNS + `extraEgress` remain (R4).
- **Hosted service keeps person-to-person credits and agent compensation off.** The check now recognises the settings the managed chart sets (`CLAWQL_MANAGED_MULTI_TENANT`, `CLAWQL_HOSTED_BILLING`), so both features stay off there even when someone switches them on. The managed chart refuses to turn those two settings off through `extraEnv` or `extraEnvAppend`. Self-hosted installs keep their behaviour unless they set one of the two.
- **WORM repair marker + HTTP append allowlist (R1/R2).** `WORM_HASH_DIALECT_REPAIRED` records `assessedMismatchedIndices`; strict verify tolerates only that list; one marker per chain; writable only via `clawql worm repair-dialect`. `POST /entries` refuses `HUMAN_APPROVAL` / repair / unknown types. Regulated Helm refuses `0.0.0.0/0` in `publicEgressCidrs` or `extraEgress` ipBlock (R3). TEE sign must stay synchronous under `BEGIN IMMEDIATE` (R5).
- **Sign-in and Postgres payments audit logs with several writers.** Reading the chain head and saving the entry are now one locked transaction, so processes that share a log no longer lose entries. A sign-in log that a killed process had blocked continues from its newest entry; no stored entry is changed. New Postgres payments entries are hashed in the field order Postgres returns, so an untouched entry passes verification. Entries written before this keep their hash and can still show `hash mismatch`. While another process holds the sign-in log, entries wait in a queue for up to 30 seconds and other requests go on. At most 5,000 entries or 8 MB wait, and entries for requests without a valid token may use only 80% of that and wait behind the others; what does not fit or cannot be saved in time is counted in an `AUTH_AUDIT_ENTRIES_LOST` entry. Stop processes on an earlier version before you start this one if they share a sign-in log file.
- **HTTP harness-only append + wide CIDR refuse (S2/S3).** `POST /entries` allowlist is Cline / OpenHands / agent events only; server stamps `metadata.appendedVia: "http"` (caller cannot set it). Regulated Helm refuses IPv4 prefixes shorter than `/16` and IPv6 shorter than `/32` in `publicEgressCidrs` / `extraEgress` ipBlock.
- **WORM repair-dialect operator gates (S1/T1).** On first boot with the fixed encoder the server writes `WORM_DIALECT_FIXED` (never via HTTP). `clawql worm repair-dialect` refuses mismatches at/after that chain index, prints each mismatch’s type and `writtenAt`, requires `--confirm`, records `metadata.repairedBy`, and refuses inside an agent harness. Process appends stamp `metadata.appendedVia: "process"`. Advisory published: [`docs/security/advisories/2026-11-28-bun-cbor-worm-hash-collapse.md`](docs/security/advisories/2026-11-28-bun-cbor-worm-hash-collapse.md).
- **WORM_DIALECT_FIXED concurrent boot (U1).** The at-most-one check runs inside the same `BEGIN IMMEDIATE` / `LOCK TABLE` as the insert (`returnExistingOfType`). Concurrent MCP / CLI / inference boots sharing `CLAWQL_HOME` treat “already exists” as success. Repair uses the earliest `WORM_DIALECT_FIXED` as the cutoff when duplicates exist from a pre-fix race.
- **Dashboard production harness refuse (V1).** Production managed console refuses boot when `CLAWQL_E2E_HARNESS`, `CLAWQL_MANAGED_AUTH_MOCK`, or `CLAWQL_DESKTOP_MANAGED_FIXTURE` is set; `e2e-passkey` is rejected under `NODE_ENV=production`. Helm / Pulumi refuse the same flags.
- **Mandate park WORM session id is tenant-scoped (D6a / gRPC-T1).** `HUMAN_DECISION_REQUESTED` now uses `tenantScopedSessionId` from the MCP request ALS (and stamps `metadata.tenantId` / `metadata.sub`) instead of bare `CLAWQL_SESSION_ID`. HTTP and gRPC parks that share a verified tenant therefore group under `tenantId::sessionId` in WORM listings.
- **TLC jar pin is a stable release (X1).** `ensure-tla2tools.sh` pins `tlaplus` **v1.7.4** (non-prerelease) by SHA-256. Do not pin `v1.8.0` / `rolling` — those tags rebuild and overwrite the same URL. Bumps require a reviewed PR. Formal TLC workflows keep `contents: read` only.
- **D6b dashboard/desktop wire (DB1–DB9, DT1–DT6).** Vitest suites under `apps/dashboard` drive managed review / security-keys / desktop Host+token gates over the real route handlers (loopback Supabase stub). Effect 4 exit failures now surface `cause.failures[0].error` so first-passkey enroll returns `recent_sign_in_required` instead of a generic challenge error. CI: `d6b-wire` job in `regulated-refusals.yml`.
- **D6b Y1/Y2.** Desktop DT rows go through `middleware.ts` then `api/local/providers` (fault: drop route guard → DT2 red). DB8 uses an in-process ES256 software authenticator; DB10 is a well-formed assertion with a corrupted signature (403, still pending).
- **D3 signed `:nightly` freshness + K2 log capture.** Signed kind job prints OCI `org.opencontainers.image.revision` / `Created` and fails early if the revision lacks WORM S3 fail-fast (`2cad86add`) or the image is older than ~26h. K2 collects previous+current logs (no `--tail`) and waits for at least one restart before judging a missing credential line.
- **Docker publish MCP job timeout.** `build-push-mcp` timeout raised 60→120m so the OCI layout build is not cancelled mid-job (that left `:nightly` stale and broke D3 K2).
- **D3 revision from cosign when OCI Labels are null.** Signed stale-image gate falls back to Fulcio `githubWorkflowSha` (`1.3.6.1.4.1.57264.1.3`) when `org.opencontainers.image.revision` is missing on the promoted `:nightly` index.
- **Org dashboard: a new API key was put in the page address.** `/credits/org` now shows it once, in the reply to the form, and a refresh cannot make a second key. A `key` in the address is no longer shown. Rotate any key that was made on this page before.

### Changed (folded from former Unreleased)

- **Decide family id `gliner-decide`** — live Fast Decision / WORM backend id is now `gliner-decide` (stub `gliner-decide-stub`, HTTP fallback `gliner-decide-http-fallback-heuristic`) so the name matches GLiNER2.5-Decide. The old `gliner2` family id is **removed** (no alias). `PRODUCTION_TRUSTED_SCORER_BACKEND` is `gliner-decide`. Frozen historical fixtures may still say `scorerBackend: "gliner2"`; that is archival only.
- **Host MCP container + Helm: Bun `--smol` default** — Distroless Bun 1.4 runtime (`bun --smol`); Node escape retained. Aligns with measured Cloudflare multiturn defaults.

### Added (folded from former Unreleased)

- **Mandate Idempotency-Key on REST** — OpenAPI ops that declare `Idempotency-Key` set `riskHints.idempotencyCapable`; REST execute sends `Idempotency-Key: clawql-mandate:<executionId>` after atomic consume.
- **Formal methods (ADR 0014)** — TLA+/Quint for protocol races; Lean policy-kernel oracle; mandate TLC dual CI.
- **Security: atomic mandate consume** — Postgres multi-node / SQLite single-node; `outcome_unknown` Review; local hash-chained WORM on by default; remote Object Lock on Cloud paid / regulated.
- **Routing catalog honesty** — `calibrated: false` until live catalog matches frozen routing digest.

### Changed

- **clawql.com marketing** — flattened Tailwind Plus `landing-page/demo/` into [`apps/www/`](apps/www/); unused Oatmeal `pages/` + sibling `components/` copies removed.
- **docs.clawql.com** — Next + OpenNext app moved `website/` → [`apps/docs/`](apps/docs/). Markdown sources stay in [`docs/`](docs/); ops runbooks stay in [`docs/website/`](docs/website/). Worker name `clawql-docs` and image `clawql-website` are unchanged.
- **Eval code** — Harvey LAB, ExtractBench, Agents OpenBench, harness-compare, and MCP OpenBench tasks live under [`benchmarks/`](benchmarks/) (was `benches/` + repo-root `openbench/`). Specs stay in [`docs/benchmarks/`](docs/benchmarks/); executor-comparison scripts stay in [`scripts/benchmarks/`](scripts/benchmarks/). Repo-root `integrations/` is gitignored for local-only experiments (not [`docs/integrations/`](docs/integrations/)).
- **Security curriculum sources** — 30-module bodies + build scripts moved `tools/security-curriculum-v30/` → [`docs/security/security-curriculum-v30/`](docs/security/security-curriculum-v30/). Published modules stay in [`docs/security/security-best-practices-series/`](docs/security/security-best-practices-series/). Docs site `/tools` is still the MCP tool catalog (`apps/docs/src/app/tools/`).
- **Ontology entity JSON Schema** — canonical copy is [`packages/clawql-ontology/schemas/ontology/entity.schema.json`](packages/clawql-ontology/schemas/ontology/entity.schema.json) (npm-shipped). Duplicate repo-root `schemas/` removed. Example entities stay in [`docs/examples/ontology/`](docs/examples/ontology/). The `$id` URI `https://clawql.dev/schemas/ontology/entity.schema.json` is unchanged.
- **Sample stacks live under docs** — repo-root `examples/` moved to [`docs/examples/`](docs/examples/) (Compose, IDP sidecars, ontology `.cqe`, Streams celld). These are documentation samples, not a product surface. Docs site [`/examples`](https://docs.clawql.com/examples) remains case-study walkthroughs. CLI fallback for entities is `docs/examples/ontology/entities`.
- **npm is the lockfile** — removed leftover root `bun.lock`. CI is `npm ci` / `package-lock.json`. `yaml@1.10.3` pin stays in npm `overrides`.
- **Brand logo** — dropped unused repo-root `ClawQL-logo.jpeg` (same bytes as `apps/www/public/`, `apps/docs/public/`, `apps/dashboard/public/`).
- **Cluster install artifacts** — Helm charts live at [`manifests/charts/`](manifests/charts/) (Istio-style); Kustomize overlays at [`manifests/kustomize/`](manifests/kustomize/). Packer templates moved to [`infra/packer/`](infra/packer/) (`scripts/packer/` bake/boot scripts unchanged). Install: `helm upgrade --install clawql ./manifests/charts/clawql-mcp`. Argo CD `source.path` for the IDP umbrella is `manifests/charts/clawql-idp`.
- **Tax evidence counts an agent cash-out once.** The yearly pack counted the cash-out and also the payout that carried it. Packs for 2026 made by 7.2.0 or a pre-release of 8.0.0 can be too high: run `payments accounting tax-evidence --tax-year 2026` again. The audit log itself is correct.
- **`payments stripe webhook dismiss --reason "…"` keeps the reason.** Free text was dropped, so the command always refused.
- **Workspace `clawql-*` npm versions reset to `0.1.0`** for first publish — replaces in-tree `8.0.0` lockstep with `clawql-mcp` major (nothing was on npm except `clawql-mcp@7.2.0`, `clawql-ouroboros@0.1.1`, `mcp-grpc-transport@0.2.0`). Policy: [`docs/release/clawql-workspace-package-versioning.md`](docs/release/clawql-workspace-package-versioning.md). Targets: [`scripts/release/package-npm-version-targets.json`](scripts/release/package-npm-version-targets.json). Checklist: [`docs/release/workspace-packages-0.1.0-checklist.md`](docs/release/workspace-packages-0.1.0-checklist.md).
- **`clawql-observability` version reset to `0.1.0`** (detail: [`docs/release/clawql-observability-versioning.md`](docs/release/clawql-observability-versioning.md), package [`CHANGELOG`](packages/clawql-observability/CHANGELOG.md)).
- **`mcp-api-adapter`** unpublished draft `0.6.0` → **`0.1.0`** first publish.
- **`clawql-ouroboros`** in-tree aligned to published **`0.1.1`** (not reset to `0.1.0`).

- **The accounting export has one expense row per payout.** A cash-out had three expense rows and a row for staging it, and a direct payout had two, in all four formats since 7.2.0. A payout is now dated when it was sent, a reversal is its own row, and dry runs have none. If you imported an earlier export into your books, export the same period again and compare the totals of the payout accounts.
- **Payments compliance posture** — prepaid cross-tenant P2P and agent compensation default **off**; forced off when `CLAWQL_MANAGED_HOSTING=1`. Closed-loop **company org credits** (role budgets, CFO allocate, within-org transfer) allowed on managed — [`docs/payments/org-credits.md`](docs/payments/org-credits.md), [`hosted-vs-self-hosted-compliance.md`](docs/payments/hosted-vs-self-hosted-compliance.md).
- **Enterprise control plane (scaffold)** — company-email SSO domain enforcement (`CLAWQL_AUTH_OIDC_ALLOWED_EMAIL_DOMAINS`), org user admin (invite/suspend/remove), unified org spend summary + Prometheus gauges, CLI `clawql payments org …` — [`docs/enterprise/control-plane.md`](docs/enterprise/control-plane.md).
- **Enterprise next slices** — per-org IdP routing (`verifyOidcBearerTokenWithOrgRouting` + `createOrgCreditsIdpRouter`), seat entitlements + manager→report transfers, deduction waterfall (member → pool → overage), Grafana [`clawql-enterprise-org-spend.json`](docs/grafana/clawql-enterprise-org-spend.json).
- **Payments plan entitlements** — every plan sets `mcp_executions_unlimited: true`; inference caps remain separate from MCP search/execute (GTM unlimited-executions promise).

### Fixed

- **Outside writes are held on the hosted gateway.** A write that needs approval failed there with "org_id is required for pending_executions". It is now held for the company of the verified session, also when several companies call at the same moment. GraphQL and gRPC calls send the key of their own company, and `submit_program_proposals` works on the hosted gateway.
- **ChatGPT app settings are saved.** They were kept in the memory of one gateway, so a restart or another gateway did not know them. They are now in the shared state database, or in a file when there is none.
- **npm packaging** — `clawql-mcp` declares `clawql-chatgpt-extensions`, which it needs to start; `clawql-web` and `clawql-documents` declare `clawql-audit` and `clawql-mcp-events`. `clawql-ouroboros` is **0.2.0** (npm's 0.1.1 is older code). npm installs report the `clawql-mcp` version instead of the `clawql-providers` version.
- **npm publish** — the release stops at the first package that fails, and no longer falls back to a bundled `clawql-mcp`.
- **Failed tokens on the gateway are cheap and limited.** With Postgres state, each invalid token cost up to several database transactions, so a flood filled the connection pool, used more and more memory, and made valid requests wait for seconds. Requests that arrive together now share one read of the key stores, and the token is checked before the request body is read. More than 120 failed tokens a minute from one address, or 3,000 over all, get 429. Valid tokens keep working, also from the same address, and an expired token still gets 401, so clients sign in again. See [Failed tokens on the gateway](docs/security/idp-login-abuse-ownership.md#failed-tokens-on-the-gateway).
- **Added sources use only their own address and credentials.** A call to a source from `sources.json` goes to the address in that source's own document, with only the credentials set for that source. `execute` refuses when either is unclear. Credentials for an added source are keyed `source:<id>` in `CLAWQL_PROVIDER_AUTH_JSON`; the plain id also works unless a provider has that name. Provider tokens, `CLAWQL_HTTP_HEADERS` and `CLAWQL_API_BASE_URL` no longer apply to added sources. See [`docs/getting-started/custom-sources.md`](docs/getting-started/custom-sources.md#address-and-credentials).
- **Pulumi edge CI 401 on account-scoped Cloudflare tokens** — `/user/tokens/verify` often returns 401 for Workers account tokens after R2 bucket create succeeds. Accept `CLOUDFLARE_API_TOKEN_ID` (or explicit `CLAWQL_R2_*` S3 keys) when deriving R2 credentials for the Pulumi state backend ([`scripts/pulumi/ensure-r2-state-backend.sh`](scripts/pulumi/ensure-r2-state-backend.sh)).

### Added

- **gdp-ts compile-time authorization proofs (layer 1)** — `@gdp-ts/core` + `packages/clawql-gdp` (Effect `name*` helpers, branded ids). Sensitive paths demand proofs: source approve (`ApproverMayApproveSource`), mandate resume (`MandateArgsMatch`), checkout user bind (`VerifiedCheckoutSessionUser`), account delete (`RecentSignIn`), API key issue (`IssuerAuthorized`), memory erase (`EraseAuthorized`), event/JetStream publish (`PayloadRedacted`). ESLint gdp-ts preset (errors in CI Lint) + `npm run test:gdp-mistakes` compile-fail snapshots + Cursor skill under `.cursor/skills/gdp-ts`. Proofs are minted only where the real check runs and are never stored. Agent skills: gdp-ts hardens platform gates and can gate TypeScript promotion; it is not runtime authority or containment — gateway must never accept proof objects from scripts. Complements Panguard/OpenAPPA; does not replace them. [ADR 0013](docs/adr/0013-gdp-ts-compile-time-auth-proofs.md).
- **Product console kit** — TypeScript + shadcn for self-hosted `apps/dashboard` **and** managed `cloud.clawql.com` (`CLAWQL_CONSOLE_SURFACE=managed`). Marketing (`apps/www`) stays Tailwind Plus Oatmeal. Catalyst is not the console kit. [ADR 0012](docs/adr/0012-console-typescript-shadcn.md).
- **Post–Sep 7 wave (through #1196)** — Fast Decision + unified capability lifecycle; inference gateway ladder (`/v1`→`/mcp`→`/memory`→`/decision`→`/events`); operation-risk-from-spec + execute pause/resume; toolkits packaging; self-serve Stripe checkout; sources propose; ouroboros tools opt-in; OTEL-only observability trim; CodeGraph purge; Bursty Streams / BurstWatch / celld AWS burst path; dashboard topology; outbound x402 payer; customer provisioning; MCP UI starters; ChatGPT MCP extensions; repo layout (`apps/`, `manifests/`). Detail bullets follow (folded from Unreleased).
- **Execute pause / resume for mandates** — `execute` parks `mandate` calls under `~/.ClawQL/pending-executions/` (args-hash bound), returns `executionId` + approval CLI/tool hints, WORM `HUMAN_DECISION_REQUESTED`. MCP `resume` + `clawql resume <id>` (or `--decline`) approve and run exactly the parked payload. Spec: [`docs/specs/risk/execute-pause-resume-v0.1.md`](docs/specs/risk/execute-pause-resume-v0.1.md).
- **Operation risk from the spec** — every imported operation gets `risk` (`allow` / `mandate` / `block`) at load: OpenAPI/Discovery by HTTP method, GraphQL query vs mutation, gRPC `NO_SIDE_EFFECTS`, MCP annotations only from trusted sources. Surfaced in `search` results and `execute` refusals (`mandate_required` / `blocked`). Per-op overrides in `~/.ClawQL/operation-risk.json` (WORM-logged as `OPERATION_RISK_OVERRIDE`). Spec: [`docs/specs/risk/operation-risk-from-spec-v0.1.md`](docs/specs/risk/operation-risk-from-spec-v0.1.md).
- **Inference gateway ladder (8.0.0)** — `/v1` → `/mcp` → `/memory` → `/decision` on the Managed Edge Gateway. `POST /decision` (+ `/v1/systemone` alias) wraps Fast Decision with System One `choice`/`noul` (explicit **400** for `score`), calibration honesty (`calibrated: true` only for `search_provider_tool_routing` + `gliner2`), and per-site escalate/abstain defaults. `/memory` REST façade over `clawql-memory` (ingest/search/list/get/erase); erase purges vault + `memory.db` + pgvector + `ontology.db`, **crypto-shreds** per-note keys so git/R2 history stays ciphertext-only, WORM-logs opaque `pathId` + content hash only (never readable path/body), and appends erased hashes to `.clawql/erasure-deny.json` (export jobs skip them). Docs: ladder [§ Erasure](docs/specs/inference/gateway-ladder-v0.1.md#erasure), [memory-obsidian](docs/memory/memory-obsidian.md#erasure-crypto-shredding), Learn memory / plugins / inference pages synced. Enrichment: virtual-key `memoryEnrichment` **outranks** `x-clawql-memory-enrich` / env; scoped to `Memory/<scope>/`; `x-clawql-memory-ids` + WORM audit for Evidence. Spec: [`docs/specs/inference/gateway-ladder-v0.1.md`](docs/specs/inference/gateway-ladder-v0.1.md).
- **Evidence section headers for agents** — `read_around` / eval harness prefix retrieved bodies with identity metadata: code `// file: path`, docs `### {doc} · §{n} · {heading} · ~{pct}% through document`. Fixes unanswerable “which file exports…?” when path was only in the section id; enables structural/depth questions later. Tests: `packages/clawql-memory/src/recall/read-around.test.ts`, `benchmarks/pageindex-ab/scripts/format_section_evidence.test.mjs`.
- **Vault BM25 ranker + `read_around`** — `CLAWQL_MEMORY_VAULT_RANKER=idf|bm25` (default `idf`); Okapi BM25 length-normalized lexical scoring for `memory_recall`. New MCP **`read_around`** expands a path/chunk hit into the enclosing Markdown heading section. Preconditions for memory-stack default-route A/B ([`pageindex-ab` v0.2](docs/benchmarks/pageindex-ab-eval-spec-v0.1.md)); defaults unchanged until the scored run.
- **Frozen v0.6 routing-fresh confirmation suite** — `fast-decision-held-out-v0.6-routing-fresh` (n=75); digests in `FREEZE-v0.6-routing-fresh.md`. Score-once GHA 36199128704 + frontier 36199128630: Decide @ τ=0.80 → 37/39 among fires (≈82.7% LB / cite ≈83%), fire rate 52%; 2 above-τ search↔execute/hunt misses (not twins; escalation never sees them). Live cite remains twin-aware v0.5 rematch ≈92%; ≈83% is not the docs.clawql.com number. Closeout `DECIDE_V06_CONFIRMATION_CLOSEOUT.md`.
- **Decide live cutover (v0.6 spend)** — declared mcp↔skill twin equivalence (`candidate-equivalence.ts`); ship rule spend (equal fire-errors → prefer higher coverage); twin-aware rematch of v0.5 GHA dumps → both reject arms 0 errors, Decide 45/75 vs stock 32/75. Live defaults: model `fastino/GLiNER2.5-Decide`, T=0.75, routing τ=0.80. Docs: `DECIDE_V06_CUTOVER.md`, `CATALOG_TWIN_EQUIVALENCE.md`, `V06_SHIP_RULE_SPEND.md`.
- **Stock vs Decide four-arm compare** — `fast-decision-stock-vs-decide.yml` + `scripts/compare-stock-vs-decide-v04.mts` (marker `.run-stock-vs-decide`). Arms: stock/Decide forced EM + stock locked (T=4,τ=0.70) + Decide (T,τ) refit on same fit set; frozen v0.4 eval; reports fire rate, errors among fired, CP LB. Does not rewrite v0.4 closeout. Decide model: `fastino/GLiNER2.5-Decide`.
- **Fast Decision held-out v0.2 (Harvey LAB)** — `fast-decision-held-out-v0.2-harvey` suite (24 cases) mined from R2 `clawql-openbench-traces` nemotron-clawql transcripts (tasks 001/002/004/008/012/018). Covers tool routing, skill fast-path, doc type, ontology flags, field mapping, Pattern E, and pre-compaction cache. Provisional GT from successful vs failed Lab tool sequences; `adjudicated=false` until frontier labels. Select via `scripts/run-held-out-adjudication.mts --suite v0.2-harvey`. Provenance: `packages/clawql-core/src/classifier/held-out/fixtures/HARVEY_V02_PROVENANCE.md`.
- **Frontier GHA suite select** — `fast-decision-frontier-adjudication.yml` accepts `suite` (`v0.1` | `v0.2-harvey` | `v0.3-routing-fresh` | `v0.4-routing-fresh`) via `workflow_dispatch` / `repository_dispatch` `client_payload.suite`; daily schedule adjudicates v0.1 + v0.2-harvey. Artifacts named `held-out-frontier-adjudication-<suite>`. Fetch/rescore: `SUITE=v0.4-routing-fresh RESCORE=1 bash scripts/fetch-frontier-adjudication-artifact.sh`.
- **v0.4 frontier productionTrusted** — GHA run 36144911649 (PR #1147 marker): live Sonnet 4.6 + gliner2 on `fast-decision-held-out-v0.4-routing-fresh` → acc 0.80 / MCE 0.118 / `productionTrusted=true`; frontier GT ≡ provisional 40/40; @τ=0.70 cov 0.45, 18/18 among-accepted (n=40; 95% LB ≈82%). **v0.4 spent**; next retune starts at v0.5. Summaries under `fixtures/frontier-runs/`.
- **Frontier judge candidateId policy** — cosmetic remaps only (quote/case), logged `before→after` in run summary (`candidateIdRemaps`); semantic label/suffix remaps fail the case instead of silently re-pointing the judge answer.
- **Frontier Harvey-style marker PR** — path-filtered `pull_request`/`push` on `packages/clawql-core/src/classifier/held-out/.run-frontier-adjudication` (first non-comment line = suite). Same-repo PR runs live judge without agent `actions:write`; remove marker after labels land.
- **Ontology-enriched Fast Decision scoring** — catalog-generated ontology + optional `ToolRoutingHint`; held-out packs into GLiNER when **`CLAWQL_FAST_DECISION_ONTOLOGY=1`** (default **off** after clean v0.3). Harvey A/B = **contaminated-smoke**; clean v0.3 = **no evidence of benefit** (see `ONTOLOGY_ENRICHMENT_EVAL_LOG.md`). Spec: [`capability-ontology-from-catalog-v0.1.md`](docs/specs/classifier/capability-ontology-from-catalog-v0.1.md).
- **Capability ontology from live catalog (spec)** — draft v0.1: optional `whenToUse` / `whenNotToUse` / `distinguishFrom` on `ToolDefinition`/`SkillDefinition` (parameterNotes pattern); build-time ontology + digest; hand overrides audited; eval records digest.
- **Fresh routing held-out v0.3** — `fast-decision-held-out-v0.3-routing-fresh` (34 cases) isolated catalog draft; frozen digests in `FREEZE-v0.3-routing-fresh.md`. **Spent for tuning** after clean dual-arm.
- **v0.3 dual-arm readout** — pre-registered then both arms; ontology-on 0.794→0.706 provisional GT (point estimate negative, not significant; sibling/shell flat). Not productionTrusted.
- **Catalog-generated capability ontology (types + generator + per-ID enrichment)** — `ToolRoutingHint` on `McpToolDefinition`/`SkillDefinition`; `generate-capability-ontology` from frozen catalog; exact-id enrichment never packs `requiresStructuredCorpus` / `STRUCTURED_CORPUS_PREFERRED`; eval summary records `ontologyDigest`.
- **§13.5 CE export via GitHub OIDC** — `aws-celld-burst-section13-dry-run.yml` accepts `CLAWQL_CE_ROLE_ARN` (vars or secrets) to assume an IAM role with Cost Explorer read via `id-token`; static `CLAWQL_CE_*` keys remain preferred when present. Operator CloudFormation: `infra/aws-celld-burst/iam/github-oidc-ce-export-role.yaml`. Still fail-closed; never invents `$Y`.
- **GLiNER2 multi-label classify scoring** — sidecar `gliner2_scores` uses `classification(..., multi_label=True)` instead of entity-extract-only so Fast Decision candidates get calibrated confidences (entity-extract often returned all-zero for skill/schema ids). Unit tests in `infra/gliner-sidecar/test_app.py`; frontier/live-smoke GHA run them; live smoke asserts non-all-zero scores; post-#1119 audit requires the multilabel path.
- **Fast Decision task framing** — GLiNER classify text is prefixed with the use-site description (`taskFraming`) so multi-label scoring sees the decision job; held-out fixtures clarify underspecified pattern/sgdop/precompact cases without inventing labels.
- **productionTrusted DEFAULT criteria + zero-signal abstain** — held-out `productionTrusted` always requires `DEFAULT_VALIDATION_CRITERIA` (wiring criteria cannot light it); calibration abstains on all-zero confidences and reports `noCalibratableScores` instead of inventing accuracy from fixture order.
- **§13.5 CE export GHA path** — `aws-celld-burst-section13-dry-run.yml` credential-gates on `CLAWQL_CE_*` (preferred) / usable AWS secrets; optional `workflow_dispatch` / `repository_dispatch` (`section13-ce-export`) runs fail-closed Cost Explorer CSV export + `scripts/fetch-section13-ce-export-artifact.sh`.
- **Audit `dollarY` honesty** — post-#1119 audit asserts dry-run `dollarY===null` (canonical field) and requires CE GHA path for section13-dry-run DONE.

- **§13.5 / celld AWS credential overrides** — `CLAWQL_CE_*` (Cost Explorer) and `CLAWQL_CELLD_AWS_*` (lease fetch) override `AWS_*` so mixed sandboxes can keep R2 sync keys in `AWS_*` without inventing `$Y` / leases; still refuse when the effective key equals `CLAWQL_SYNC_*`.
- **Post-#1119 audit honesty** — `scripts/audit-post-1119-remaining-gaps.mts` marks frontier live corpus DONE when GHA live labels fetch, and scaffold/dry-run rows DONE when in-repo paths are complete; `goalComplete` still requires real CE CSVs.
- **Frontier artifact re-fetch** — `scripts/fetch-frontier-adjudication-artifact.sh` downloads into a temp dir then promotes (avoids `gh run download` refusing to overwrite existing label files on audit re-runs).
- **celld S3 lease fetch** — `infra/aws-celld-burst/fetch-celld-leases-from-s3.sh` fail-closes on R2-sync keys / missing bucket / empty prefix; `parseCelldLeaseSnapshotJson` feeds `CelldFleetHealthService` (also via BurstWatchSources bootstrap).
- **BurstWatch sources bootstrap** — `BurstWatchSourcesService` starts Pod + NodeClaim informers onto BurstWatchStub when kubeconfig works; optional Istio access-log tail + celld lease-snapshot fleet health (`celldLeaseSnapshotJson` / `celldLeaseSnapshotPath`); unavailable sources reported honestly (no invented events).
- **Frontier GHA builds merkle before core** — `fast-decision-frontier-adjudication.yml` runs `npm run build -w clawql-merkle -w clawql-core` so DTS resolve does not fail on `clawql-merkle` after `npm ci`.
- **BurstWatch lease operator glue** — `scripts/run-burst-watch-from-s3-leases.sh` + `burst-watch-from-celld-leases.mts` fetch (fail-closed) then evaluate host lease snapshots via `BurstWatchSources` (no invented leases).
- **Post-#1119 gaps audit script** — `scripts/audit-post-1119-remaining-gaps.mts` reports capability gate / productionTrusted / frontier / watches / §13 honestly (`goalComplete` only when live evidence exists).
- **Istio access-log file tail** — `IstioAccessLogTailService` follows an NDJSON Envoy/ztunnel access-log path into BurstWatchStub; missing path fail-closed (no invented denials).
- **Karpenter NodeClaim informer** — `NodeClaimInformerService` watches `karpenter.sh/v1` NodeClaims into BurstWatchStub via lifecycle mapping; unavailable without kubeconfig (fail-closed).
- **Frontier GHA co-runs live GLiNER2** — `with_gliner` (default on schedule / dispatch) installs Fastino GLiNER2 + starts sidecar so the same artifact reports `scorerBackend=gliner2` when secrets pass; timeout 90m.
- **§13.5 Cost Explorer export scaffold** — `infra/aws-celld-burst/loadtest/export-cost-explorer-arms.sh` fail-closes on R2-sync keys / missing STS / empty CE rows; wired into §13 dry-run CI tests.
- **§13.5 k6 → metrics merge** — `merge-k6-summaries-to-metrics.mjs` extracts p99/drops from three arm summaries; `spikeSeconds` must be operator-supplied (Grafana); k6 `RESULT_DIR` writes `k6-arm-*.json`.
- **Held-out `--labels-in` rescore** — `parseLiveAdjudicationLabels` / `loadLiveAdjudicationLabelsFromJsonFile` refuse dry-run provenance; `scripts/run-held-out-adjudication.mts --labels-in` replays GHA live labels; `RESCORE=1` on `fetch-frontier-adjudication-artifact.sh` runs live GLiNER validation when URL is set.
- **Frontier schedule + full held-out coverage** — daily cron on `.github/workflows/fast-decision-frontier-adjudication.yml` (credential-gated; skip-notice when secrets absent) so live labels can land without agent `actions:write`; `scripts/fetch-frontier-adjudication-artifact.sh` downloads the latest live artifact fail-closed; held-out suite now covers all 9 builtin use sites (still `adjudicated=false` until frontier labels).
- **productionTrusted requires live GLiNER2** — held-out gate now needs `adjudicationKind: "live"` on every case **and** scorer `backendId === "gliner2"` (prior/heuristic/stub/fallback cannot light the flag); reports include `scorerBackend`.
- **Held-out runner wires GLiNER2 primary** — `scripts/run-held-out-adjudication.mts` uses `createGlinerFastDecisionScorerLayer` (live when `CLAWQL_FAST_DECISION_GLINER_URL` set; else honest `gliner2-stub`); summary reports `scorerBackend` / `glinerLiveConfigured`. Frontier GHA passes optional `vars.CLAWQL_FAST_DECISION_GLINER_URL`. Dry-run adjudication sets `adjudicationKind: "dry-run"` and **cannot** light `productionTrusted`.
- **§13.5 filler fail-closed tests** — `infra/aws-celld-burst/loadtest/fill-result-from-exports.test.mjs` (`node --test`); wired into §13 dry-run CI.
- **Live R2 → fleet-health smoke** — `scripts/celld-fleet-health-r2-smoke.mts` lists Cloudflare R2 via `CLAWQL_SYNC_*` and feeds `evaluateCelldFleetHealth` (honest: not EKS leases / not §13.5); optional `sourceNote` on fleet-health args.
- **Optional live GLiNER2 CI** — `scripts/gliner2-live-sidecar-smoke.sh` + [`.github/workflows/fast-decision-gliner2-live.yml`](.github/workflows/fast-decision-gliner2-live.yml) (`workflow_dispatch`, CPU torch + HF cache; asserts `backend` starts with `gliner2:` — not `productionTrusted`).
- **Operator path for remaining external gaps** — frontier GHA accepts `repository_dispatch` (`frontier-adjudication`) + explicit skip-notice when secrets missing; `infra/aws-celld-burst/loadtest/fill-result-from-exports.mjs` fills §13.5 from Cost Explorer CSVs + k6 metrics (fail-closed, no invented `$Y`).
- **§13 dry-run CI** — [`.github/workflows/aws-celld-burst-section13-dry-run.yml`](.github/workflows/aws-celld-burst-section13-dry-run.yml) path-filtered + `workflow_dispatch` harness asserting `status=dry-run` and null `$Y` / p50/p99 (not publishable as §13.5; live EKS + Cost Explorer remain operator-owned).
- **§7 frontier-judge HTTP sidecar + optional GHA** — `scripts/frontier-judge-http-server.mts` (Anthropic Messages / OpenRouter) implementing `CLAWQL_FAST_DECISION_JUDGE_URL`; workflow `.github/workflows/fast-decision-frontier-adjudication.yml` (workflow_dispatch / `repository_dispatch`, credential-gated like Harvey LAB).
- **Post-#1119 gap close** — MCP capability gate **default-on** (`CLAWQL_CAPABILITY_LIFECYCLE=0` opt-out) with lazy session-catalog bootstrap (`catalog-bootstrap.ts`, ATR tokens / `CLAWQL_CAPABILITY_SESSION_SEED` / Core default seed ∪ process-registered MCP tools via `noteProcessRegisteredCapabilityTools`); §7 `FrontierAdjudicator` dry-run + HTTP judge port + `scripts/run-held-out-adjudication.mts`; GLiNER sidecar `gliner2` Docker target + compose `--profile live` + `scripts/gliner-sidecar-smoke.sh`; `BurstWatchStub` / `BurstWatchLoop` controller stack + placement variance sim; §13 `loadtest/dry-run.mjs` (null `$Y`, `status: dry-run`); Istio denial NDJSON adapter + Karpenter lifecycle façade + celld fleet-health lease evaluator → watch queue / WORM types.
- **Fast Decision §7 held-out runner + GLiNER sidecar** — embedded suite `fast-decision-held-out-v0.1` with `productionTrusted` gated on frontier adjudication; HTTP sidecar at [`infra/gliner-sidecar/`](infra/gliner-sidecar/) (`mock` default / optional `gliner2`); scorer reports `gliner2-http-fallback-heuristic` when URL is set but HTTP fails (never claims live GLiNER on fallback).
- **Capability lifecycle §3.5.1 register-side** — `clawql-harness` wires `ctx.tools.register` through `CapabilityRegisterIntercept` when `enableCapabilityRegisterIntercept` / `CLAWQL_HARNESS_CAPABILITY_REGISTER=1` (independent of the MCP `CLAWQL_CAPABILITY_LIFECYCLE` gate); default wiring shares `getCapabilityLifecycleRuntime()` catalog.
- **Burst operator session placement** — pure Effect thicc-session / load-aware / new-capacity helpers + mesh-denial bridge on `BurstOperatorService` (`packages/clawql-k8s-operator`).

- **ADR 0011 — Isolation architecture** — [`docs/adr/0011-isolation-agent-substrate-sandbox-celld.md`](docs/adr/0011-isolation-agent-substrate-sandbox-celld.md): decision that untrusted code belongs in `clawql-sandbox` and fixed-shape orchestration in celld. **Implementation status:** Control-plane _adapter stub_ (mock + optional HTTP façade) — not a vendored Google Agent Substrate dependency. Backend kind `agent-substrate` leads auto-selection only when explicitly configured.
- **Fast Decision Primitive (leg 5 / 8.0.0)** — calibrated closed-category classifier in [`packages/clawql-core/src/classifier/`](packages/clawql-core/src/classifier/) (`clawql-core/classifier`): open use-site registry (9 built-ins), **GLiNER2/2.5 primary** scorer (`GlinerFastDecisionScorerLive` / `FastDecisionGlinerStackLive`; live HTTP via `CLAWQL_FAST_DECISION_GLINER_URL`, else honest `gliner2-stub`), Needle optional secondary stub, heuristic for tests, skill fast-path with per-call validity read, SGDOP peer prefilter, blocking `pre-compaction` hook + append-only stable cache block, §7 correctness/calibration harness, WORM entry types, optional `ProviderPlugin.preferredVocabulary`, ontology vocabulary-match glue. Full consolidated spec v0.4 (GLiNER primary, LensVLM §6.7a documented-not-adopted, §2.8 scope note excluding GUI-control models such as Cua-S1-4B from the candidate table, open registry): [`docs/specs/classifier/fast-decision-primitive-v0.4.md`](docs/specs/classifier/fast-decision-primitive-v0.4.md).
- **Unified Capability Lifecycle v0.2** — three-bucket `execute()` reachability (§3.5) in [`packages/clawql-core/src/capability-lifecycle/`](packages/clawql-core/src/capability-lifecycle/) plus MCP wiring (**default-on**; opt out `CLAWQL_CAPABILITY_LIFECYCLE=0` → [`capability-lifecycle-plugin`](packages/clawql-api/src/plugins/capability-lifecycle-plugin.ts) on `McpProxyPipeline`). Session catalog + rebind + lazy ATR/seed bootstrap, accept-time `validatedScope ⊆ S`, `CAPABILITY_WRITE_INTERCEPTED` / `SLOW_PATH_COMPLETED_NO_NEW_CAPABILITY` WORM, register-side port (§3.5.1 open). Spec: [`docs/specs/classifier/unified-capability-lifecycle-v0.2.md`](docs/specs/classifier/unified-capability-lifecycle-v0.2.md).
- **Bursty Streams on AWS** (draft) — [`docs/streams/aws-celld-burst.md`](docs/streams/aws-celld-burst.md) (`/streams/aws-celld-burst`): celld + Karpenter + Istio ambient under hard-zero bursts; Mechanism A vs B; §2.1 regulated IDP scenario; §13 three-arm load-test design (celld vs Karpenter scale-to-zero vs warm-pool); Modal-sourced §8.2 session-aware cell placement (thicc-session split / load-aware / new-capacity preferred) + WORM types; filler PriorityClasses; `clawql-k8s-operator` Effect scaffold (distinct from `clawql-operator`); rate-card projections only until §12/§13 measured. Manifests + k6 scaffold: [`infra/aws-celld-burst/`](infra/aws-celld-burst/).
- **Streams + celld evidence matrix** — [`docs/streams/streams-celld-evidence.md`](docs/streams/streams-celld-evidence.md) (`/streams/streams-celld-evidence`) maps Lab 5b shipped vs draft layers to commands; CI jobs **Streams celld evidence**, **Streams celld smoke (celld)** (mock), and **Streams celld full-stack** (real `clawql-mcp-http` + `mcp-api-adapter`). Specs explain why full core stays out-of-process (Workers APIs, not size) and how to demo the entire product via sidecars (`scripts/full-stack-smoke.sh`, `docker-compose.full.yml`). Cell MCP client speaks protocol **`2025-11-25`**.

- **`clawql-core` ProviderPlugin architecture ([#999](https://github.com/danielsmithdevelopment/ClawQL/pull/999))** — `ProviderPlugin` / `StandaloneSkillPlugin`, lifecycle `fireHook` (ATR never-loosen + scope-violation block events), two-tier skill index/fetch, Effect install/uninstall, dynamic module load, reference `PanguardProviderPlugin`. Horizontal packages migrated to native `ProviderPlugin`. Spec: [`docs/design/clawql-core-plugin-architecture.md`](docs/design/clawql-core-plugin-architecture.md). Migration: [`docs/getting-started/migrate-to-8.0.md`](docs/getting-started/migrate-to-8.0.md).
- **8.0.0 skills approach** — unified `search` ranks operations **and** skills (`kind: "operation" | "skill"`); shared host `SkillRegistry`; default-on `handoff` / `session-handoff` standalone pack; `MemoryVaultSeedLive`; ATR-filter for provider-bundled skills; MCP HTTP `session-start`/`session-end`; inference `modelHooks` / `withModelLifecycleHooks`.
- **8.0.0 scenario synthesis (Agent Seer §9)** — deterministic cold-start scenarios from `ToolDefinition` (+ `parameterNotes`); harness bridge `clawql-harness/bench/scenario-synthesis`; host helpers `synthesizeScenariosFromApi` / `modelHooksFromClawqlApi`.
- **MCP `skills_list` / `skills_get`** — Skills-over-MCP two-tier index/fetch against process skill registry (`clawql-api`).
- **Production dynamic plugin Layers** — `ensureClawqlApi()` / `createRegisteredMcpServerAsync()` load horizontal packages via dynamic `import()`; sync static compose remains for tests.
- **`clawql-observability` LGTM+ through Phase 5 ([#993](https://github.com/danielsmithdevelopment/ClawQL/pull/993), [#994](https://github.com/danielsmithdevelopment/ClawQL/pull/994), [#995](https://github.com/danielsmithdevelopment/ClawQL/pull/995), [#1013](https://github.com/danielsmithdevelopment/ClawQL/pull/1013))** — LGTM+ stack, Faro JWT Worker, provider registry, Alloy generator, query federation, host MCP/HTTP, Langfuse + Panguard correlation, security sensors, alerting. **First npm publish: `0.1.0`** (independent cadence; see [`docs/release/clawql-workspace-package-versioning.md`](docs/release/clawql-workspace-package-versioning.md)).
- **PixelDrop smart-upload demo ([#997](https://github.com/danielsmithdevelopment/ClawQL/pull/997))** — `/mcp-ui` template + harness for smart-upload; verified vs unproven claims documented in demo.
- **WebMCP core source adapter + diagram sources ([#984](https://github.com/danielsmithdevelopment/ClawQL/pull/984), [#985](https://github.com/danielsmithdevelopment/ClawQL/pull/985))** — WebMCP provenance wiring for core adapters.
- **`clawql-merkle` + `clawql-audit` npm wedge ([#980](https://github.com/danielsmithdevelopment/ClawQL/pull/980), [#981](https://github.com/danielsmithdevelopment/ClawQL/pull/981), [#987](https://github.com/danielsmithdevelopment/ClawQL/pull/987))** — standalone Merkle + WORM trail packages; wedge publish workflow; process WORM host dual-write when `CLAWQL_WORM_ENABLED=1` (MCP tools, API keys, inference, Panguard, execute, memory, OAuth, payments). Docs: [`docs/security/clawql-audit-standalone.md`](docs/security/clawql-audit-standalone.md).
- **`clawql-tee` simulated TEE ([#986](https://github.com/danielsmithdevelopment/ClawQL/pull/986))** — simulated TEE signing path for ID-JAG / Layer C.
- **Executor comparison harness ([#988](https://github.com/danielsmithdevelopment/ClawQL/pull/988))** — side-by-side executor bench harness.
- **Auth docs page + blog methodology landing ([#990](https://github.com/danielsmithdevelopment/ClawQL/pull/990), [#989](https://github.com/danielsmithdevelopment/ClawQL/pull/989))** — public auth documentation + methodology landing.
- **Auth audit for clawql.com ([#991](https://github.com/danielsmithdevelopment/ClawQL/pull/991))** — hosted auth surface audit + remediation notes.
- **`clawql-analytics` ([#992](https://github.com/danielsmithdevelopment/ClawQL/pull/992))** — PostHog/docs pageview adapter package; first npm publish **`0.1.0`**.
- **PixelDrop iPhone HEIC verified ([#998](https://github.com/danielsmithdevelopment/ClawQL/pull/998))** — HEIC smart-upload path verified on device; demo claims tightened.
- **Audit phase 4 publish ([#1007](https://github.com/danielsmithdevelopment/ClawQL/pull/1007))** — audit wedge publish workflow + phase-4 packaging.
- **Observability security dashboards (Phase 5) ([#1013](https://github.com/danielsmithdevelopment/ClawQL/pull/1013))** — security sensor dashboards, alerting, Langfuse/Panguard correlation docs.
- **Observability `0.1.0` versioning ([#1017](https://github.com/danielsmithdevelopment/ClawQL/pull/1017))** — reset in-tree observability to first-publish **`0.1.0`** cadence.
- **`clawql-harness` `0.1.0` ([#1019](https://github.com/danielsmithdevelopment/ClawQL/pull/1019))** — harness package version aligned to workspace first-publish policy.
- **Legal entity structured recall ([#1020](https://github.com/danielsmithdevelopment/ClawQL/pull/1020))** — ontology-backed legal-entity recall for regulated verticals.
- **Security sidebar + OSV supply chain docs ([#1021](https://github.com/danielsmithdevelopment/ClawQL/pull/1021), [#1026](https://github.com/danielsmithdevelopment/ClawQL/pull/1026))** — docs site Security section; OSV scanner / supply-chain posture.
- **PV anything-to-MCP ([#911](https://github.com/danielsmithdevelopment/ClawQL/pull/911))** — persistent-volume / workspace artifact → MCP tool bridge for IDP labs.
- **Meta-ontology three-layer ([#963](https://github.com/danielsmithdevelopment/ClawQL/pull/963))** — three-layer meta-ontology model + lint wiring.
- **ExtractBench ontology wire + Arm A prep ([#1018](https://github.com/danielsmithdevelopment/ClawQL/pull/1018), [#1023](https://github.com/danielsmithdevelopment/ClawQL/pull/1023))** — ExtractBench harness ↔ ontology integration; Arm A benchmark prep.
- **`clawql-agents` follow-on ([#967](https://github.com/danielsmithdevelopment/ClawQL/pull/967))** — agent adapter polish after initial `clawql-agents` package.
- **`clawql-network` spec v0.1 ([#1024](https://github.com/danielsmithdevelopment/ClawQL/pull/1024))** — Headscale/Tailscale/DERP/init CLI; network state Effect service; first npm publish **`0.1.0`**.
- **Effect service surface in every package ([#1031](https://github.com/danielsmithdevelopment/ClawQL/pull/1031))** — `*Live` / `*Layer` exports standardized across workspace packages.
- **Effect v4 RC spike docs ([#1035](https://github.com/danielsmithdevelopment/ClawQL/pull/1035))** — Effect 4 migration notes (runtime cutover completed in [#1197](https://github.com/danielsmithdevelopment/ClawQL/pull/1197)).
- **8.0 Learn + docs discoverability ([#1025](https://github.com/danielsmithdevelopment/ClawQL/pull/1025), [#1027](https://github.com/danielsmithdevelopment/ClawQL/pull/1027)–[#1032](https://github.com/danielsmithdevelopment/ClawQL/pull/1032), [#1036](https://github.com/danielsmithdevelopment/ClawQL/pull/1036))** — Learn sidebar (Plugins, Streams, optional MCP tools, payments/Panguard, IDP labs); `/archive`; migrate-to-8 site audit ([#1028](https://github.com/danielsmithdevelopment/ClawQL/pull/1028)); NATS IDP + KEDA lab module ([#1036](https://github.com/danielsmithdevelopment/ClawQL/pull/1036)).
- **Security status page ([#1033](https://github.com/danielsmithdevelopment/ClawQL/pull/1033))** — `/security/status` with published scan-history evidence (pass/fail retained); CI publish workflow; `SECURITY.md`; spec [`docs/design/security-status-page-spec.md`](docs/design/security-status-page-spec.md).
- **Effect v4 Stage 0 ([#1037](https://github.com/danielsmithdevelopment/ClawQL/pull/1037))** — spike inventory + try-RC workflow/CI (runtime cutover completed in [#1197](https://github.com/danielsmithdevelopment/ClawQL/pull/1197)).
- **Effect v4.0.0 production cutover ([#1197](https://github.com/danielsmithdevelopment/ClawQL/pull/1197))** — `effect@4.0.0` + `@effect/opentelemetry@4.0.0` singular stack; `Context.Service` / `Result` / Schema v4; `@effect/platform` removed (folded into `effect`); domain IO Effect-primary with thin MCP/host façades; closes [#1034](https://github.com/danielsmithdevelopment/ClawQL/issues/1034). Spike closeout: [`docs/design/effect-v4-rc-migration-spike.md`](docs/design/effect-v4-rc-migration-spike.md).
- **Docs polish ([#1039](https://github.com/danielsmithdevelopment/ClawQL/pull/1039), [#1040](https://github.com/danielsmithdevelopment/ClawQL/pull/1040))** — mobile content padding; live `/archive` pages.
- **Streams celld v0.4.0 lab + Helm ([#1041](https://github.com/danielsmithdevelopment/ClawQL/pull/1041), [#1042](https://github.com/danielsmithdevelopment/ClawQL/pull/1042))** — Lab 5 local smoke on celld **v0.4.0**; Helm `celld` stack templates + `values-streams-celld.example.yaml`; onboarding `streams` CLI; [`docs/streams/clawql-celld.md`](docs/streams/clawql-celld.md).
- **Streams celld AgentSessionDO path ([#1043](https://github.com/danielsmithdevelopment/ClawQL/pull/1043)–[#1047](https://github.com/danielsmithdevelopment/ClawQL/pull/1047))** — embed `clawql-core` **streams-slim** (Workers-safe, no webmcp/fs); Streamable HTTP MCP `search`/`execute` fetch; `memory_ingest`/`memory_recall` via MCP; `mcp-api-adapter` REST fetch; isolate audit ring → DO LTX storage. Example: [`examples/streams-celld/`](examples/streams-celld/).
- **Workspace `clawql-*` npm versions reset to `0.1.0`** — independent semver from `clawql-mcp@8`; policy [`docs/release/clawql-workspace-package-versioning.md`](docs/release/clawql-workspace-package-versioning.md); targets [`scripts/release/package-npm-version-targets.json`](scripts/release/package-npm-version-targets.json).
- **`clawql-data` (Node DuckDB)** — workspace package `packages/clawql-data` registers MCP **`data_query`**, **`data_ingest`**, and **`data_status`** when **`CLAWQL_ENABLE_DATA=1`**. Engine is **Node DuckDB** (`@duckdb/node-api`). Python `duckdb` and chDB are not supported. Harvey LAB `clawql_sql` calls **`data_query`**. Docs: [`docs/plugins/data.md`](docs/plugins/data.md).

- **Helm `managedGateway` hardening** — non-root nginx (uid 101), read-only root + emptyDir, stderr/stdout logs, tunable probes, default NetworkPolicy (DNS + MCP + inference egress). JWT ATR remains on MCP/proxy upstream.
- **Edge gateway Phase 2 (IDP proxy)** — Worker resolves Shared+/IDP upstream from per-tenant `feature_flags.idp_proxy_origin` or `CLAWQL_IDP_PROXY_ORIGIN`; Pulumi `clawql:idpProxyOrigin` plain_text binding; hop headers `X-ClawQL-Tenant-Id` / `X-Correlation-Id`. Fabric ladder: [`docs/deployment/gateway-fabric.md`](docs/deployment/gateway-fabric.md).
- **Dedicated VG Managed Edge Gateway boot** — Packer/Pulumi dedicated hosts sync the team vault then start `clawql gateway` (`/mcp` + `/v1` on `:8080`) via `bootstrap-dedicated-gateway.sh`. Package-safe `--profile process` resolves MCP/inference/proxy from checkout or npm `clawql-mcp`; published `bin/clawql-gateway-proxy.mjs`. Config: `clawql:startManagedGateway` (default on for dedicated/enterprise).
- **Cloudflare Wallets prep** — `CloudflareWalletService` (dry-run) for reserved handle `clawql.cloudflare.pay`, local Virtual Wallet ledger, discovery advert, MCP tools, and CLI (`clawql payments cloudflare-wallet *`). Design: [`docs/payments/cloudflare-wallets.md`](docs/payments/cloudflare-wallets.md). Enable with `CLAWQL_CLOUDFLARE_WALLETS=1`.
- **Credits HATEOAS gateway auth** — non-public `/credits/*` routes require ATR claims when `CLAWQL_AUTH_MODE` is `apiKey`/`oidc` (pay/QR/invite stay public; MFA for stage/confirm when `CLAWQL_AUTH_REQUIRE_MFA_FOR_FINANCIAL=1`). Overrides: `CLAWQL_CREDITS_HATEOAS_REQUIRE_AUTH`, `CLAWQL_CREDITS_HATEOAS_PUBLIC`.
- **`clawql-web` package** — pluggable `WebSearchProvider` / `WebBrowserProvider` (Tavily, Brave, SearXNG, OpenSearch, Kitesurf, Chromium/Playwright/Puppeteer, Firecrawl), search→browser fallback with pre-flight audit, MCP tools `web_search` / `web_fetch` / `web_screenshot` / `web_interact`. Docs: [`docs/web/clawql-web.md`](docs/web/clawql-web.md), [`docs/plugins/web.md`](docs/plugins/web.md).
- **Phase 1 edge gateway Worker** — [`infra/cloudflare/gateway`](infra/cloudflare/gateway): auth → D1 tier routing, REST + MCP JSON-RPC (`search` / `execute` / `memory_*` / `cache`), R2 vault ingest/recall, KV Layer 5, D1 audit, Stripe webhooks → tenant provisioning, 5‑minute interactive demo sandbox, `/status`. Unlimited MCP executions (no Worker-side meter). Pulumi `edge` deploys the bundled module; landing `/demo` + `/status` + X footer.
- **Pulumi Cloudflare edge CI/CD** — [`.github/workflows/pulumi-cloudflare-edge.yml`](.github/workflows/pulumi-cloudflare-edge.yml) runs unit tests on PR and `workflow_dispatch` `preview`/`up` against R2-backed Pulumi state (`clawql-pulumi-state`). Scripts: [`scripts/pulumi/ensure-r2-state-backend.sh`](scripts/pulumi/ensure-r2-state-backend.sh), [`scripts/pulumi/deploy-edge.sh`](scripts/pulumi/deploy-edge.sh). Reuses `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`.
- **Hosted live IaC (Pulumi profiles + Argo CD GitOps)** — extend [`infra/pulumi`](infra/pulumi) with `edge` (Cloudflare R2/KV/D1/Queues + optional Worker stub), `idp-k3s` (r7i.2xlarge K3s bootstrap), and `eks` (EKS + Karpenter IAM) profiles. Expand [`infra/gitops`](infra/gitops) (AppProject, app-of-apps, workflows + Karpenter Applications). Add kinetic [`.cqw`](infra/gitops/workflows/) packs synced by Argo CD into Argo Workflows. Operator guide: [`docs/deployment/hosted-live-bootstrap.md`](docs/deployment/hosted-live-bootstrap.md). ADR 0007 amended.
- **Go-to-market playbook (June 2026)** — [`docs/gtm/clawql-gtm-playbook.md`](docs/gtm/clawql-gtm-playbook.md): zero → shared tenancy bootstrap path aligned with IDP Platform v2 — Cloudflare-first Developer/Teams economics, AWS on first IDP customer, Karpenter shared-tenancy model, staged GPU fleet, pricing/plugin bundles, competitive one-pagers, benchmark service, checklists, and risk register.
- **IDP platform vision refresh (July 2026)** — [`docs/vision/clawql-idp-platform.md`](docs/vision/clawql-idp-platform.md) rewritten for investor + architect audiences: twelve-layer token efficiency, `mcp-api-adapter`, sovereign fleet / PorTAL / OKF, OpenBench evidence, hybrid Cloudflare→K3s→EKS deployment, and honest competitive gaps.
- **OpenBench advanced specs + Phase 1 task packs** — B-1…B-6 ledger in [`docs/benchmarks/openbench-advanced-specs.md`](docs/benchmarks/openbench-advanced-specs.md). Offline packs: `codegraph-feature-api-surface` (B-3.1), `memory-conflict-pricing` (B-4.1), `memory-stale-after-update` (B-4.2), `memory-injection-attempt` (B-4.3). Specs only — no live run IDs yet.
- **IDP NATS agent bridge (#128)** — second JetStream durable `clawql-idp-agent-bridge` on `clawql.document.>` maps `pipeline.completed` / `pipeline.failed` / `coneshare.viewer` into ClawQL MCP `memory_ingest` (+ optional `notify` / `audit`). Runtime-agnostic for Hermes / Pi / OpenClaw. CLI: `npm run nats:agent-bridge`. Helm: `nats.agentBridge.enabled`. Samples: [`docs/examples/idp/idp-nats-agent/`](docs/examples/idp/idp-nats-agent/). Runbook: [`docs/runbooks/idp-nats-agent-bridge.md`](docs/runbooks/idp-nats-agent-bridge.md).

## [7.2.0] - 2026-08-04

Minor release on the **7.0 Agentic Gateway** line: **Memory Stack 2.0**, Convergence Week **MCP 2026-07-28 / OKF v0.2 / PorTAL**, native **CodeGraph**, **mcp-api-adapter**, Managed Edge Gateway wedge, Cloud Agent / team-sync hardening, and a completed **IDP** document-event wave (including Stirling + NATS). No intentional semver-major breaks vs **7.1.0** — see behavioral notes in release notes. Release notes: **[`RELEASE_NOTES_v7.2.0.md`](docs/release/RELEASE_NOTES_v7.2.0.md)**. Announcement drafts: **[`docs/announcements/archive/announcement-drafts-v7.2.0.md`](docs/announcements/archive/announcement-drafts-v7.2.0.md)**. Inventory: **48** product/deps PRs merged after `v7.1.0` (excluding the 7.1.0 prep PR itself).

### Added

#### Memory Stack 2.0

- **Layer 2 ranking** ([#801](https://github.com/danielsmithdevelopment/ClawQL/pull/801)) — IDF + log-TF keyword scores; wikilink surface; honest embedding sync; **in-process local MiniLM** (`@xenova/transformers` / `Xenova/all-MiniLM-L6-v2`); **vectors mandatory** (keyword-only requires `CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY=1`); recall bakeoff regressions; default `CLAWQL_MEMORY_RECALL_MIN_SCORE` **0.05**.
- **Index-first recall** ([#803](https://github.com/danielsmithdevelopment/ClawQL/pull/803)) — survey OKF `index.md` / `log.md` before note bodies; large-vault body restriction; catalog boost ([`docs/memory/okf.md`](docs/memory/okf.md)).
- **Git-native Mode A** ([#804](https://github.com/danielsmithdevelopment/ClawQL/pull/804)) — `CLAWQL_MEMORY_BACKEND=git` commit-on-ingest; optional push; `result.git` on ingest.
- **Hybrid RRF** ([#806](https://github.com/danielsmithdevelopment/ClawQL/pull/806)) — path-keyed reciprocal rank fusion; `CLAWQL_MEMORY_RECALL_HYBRID=1` master switch.
- **WORM seal + recall events** ([#807](https://github.com/danielsmithdevelopment/ClawQL/pull/807)) — auto `worm_ref: sha256:…` on ingest; `MEMORY_RECALL` WORM events.
- **CodeGraph → vault flywheel** ([#808](https://github.com/danielsmithdevelopment/ClawQL/pull/808)) — `codegraph_impact` ingests `type: code_change` notes (disable with `CLAWQL_CODEGRAPH_CODE_CHANGE_INGEST=0`).

#### Convergence Week / protocol / OKF / PorTAL

- **mcp-grpc-transport 1.0.0** + Streamable HTTP — MCP **2026-07-28** (`Discover`, per-request client info); Helm alias `clawql-mcp-grpc.enabled` ([#792](https://github.com/danielsmithdevelopment/ClawQL/pull/792)).
- **OKF v0.2 trust signals** — `generated`, `verified`, `sources`, `stale_after`, `status`, `superseded_by`; `clawql memory lint|migrate|query`; MEMORY_* WORM events; recall excludes `retracted` and down-weights stale ([`docs/memory/okf.md`](docs/memory/okf.md)).
- **PorTAL flywheel** — `--format portal-bundle`, `--okf-verified` / `--okf-status` export filters, `clawql inference finetune refit` ([`docs/inference/portal-flywheel.md`](docs/inference/portal-flywheel.md)).

#### CodeGraph

- **`codegraph_sync`** — native TypeScript pipeline (index → Louvain → `GRAPH_REPORT.md` / `graph.html` → vault). No Python Graphify CLI required; optional `codegraph_sync_graphify` import path ([#793](https://github.com/danielsmithdevelopment/ClawQL/pull/793)).
- **TS/JS depth** — enclosing-scope call graphs, `extends`/`implements`/`exports`, cross-file linking, React/Next tags; **`codegraph_explore`** / **`codegraph_impact`**.
- **Multi-language tree-sitter indexing** — 30+ languages via `tree-sitter-wasms`.

#### MCP API adapter + Managed Gateway

- **`mcp-api-adapter`** ([#795](https://github.com/danielsmithdevelopment/ClawQL/pull/795), [#796](https://github.com/danielsmithdevelopment/ClawQL/pull/796)) — any MCP → OpenAPI + GraphQL + Streamable HTTP `/mcp` + gRPC + `gen-cli`.
- **Managed Edge Gateway go-live wedge** ([#746](https://github.com/danielsmithdevelopment/ClawQL/pull/746)) — `clawql gateway create|status|destroy`; compose/nginx examples; MCP acceptance of inference virtual keys (`tenantId` from `key.team`); gated Helm `inference` + `managedGateway`.

#### IDP document pipeline

- **Stirling document-stage redact** ([#810](https://github.com/danielsmithdevelopment/ClawQL/pull/810)) — `run_idp_pipeline` chains PDF bytes (`pdf_base64` bag) into Stirling `redactPdfAuto` + Nextcloud processed upload; REST binary as base64. Env: `CLAWQL_IDP_REDACT_LIST`, `CLAWQL_IDP_REQUIRE_STIRLING_REDACT`.
- **Nextcloud → NATS IDP queue** ([#810](https://github.com/danielsmithdevelopment/ClawQL/pull/810)) — `POST /idp/nextcloud/webhook` → `clawql.document.inbox.arrived` → durable `clawql-idp-pipeline` consumer. Helm: `nats.worker.idpPipeline`.
- **Coneshare analytics → NATS follow-up** ([#810](https://github.com/danielsmithdevelopment/ClawQL/pull/810)) — `clawql.document.coneshare.viewer` → Argo resume + optional Slack. Helm: `nats.worker.coneshareFollowup`.
- **Classifier train/promote BYO** ([#810](https://github.com/danielsmithdevelopment/ClawQL/pull/810)) — [`promote.sh`](docs/examples/idp/classifier-http/promote.sh); Helm pins image tag / `MODEL_VERSION` / optional model PVC.
- **NATS IDP e2e enablement** ([#812](https://github.com/danielsmithdevelopment/ClawQL/pull/812)) — Helm [`values-nats-idp.example.yaml`](manifests/charts/clawql-mcp/values-nats-idp.example.yaml); KEDA lag triggers; smoke `scripts/dev/smoke-nats-idp-webhooks.sh`; runbook [`nats-idp-e2e.md`](docs/runbooks/nats-idp-e2e.md); Agent contract [`clawql-agent-idp-nats.md`](docs/openclaw/clawql-agent-idp-nats.md) ([#128](https://github.com/danielsmithdevelopment/ClawQL/issues/128)).
- **Local Privacy Filter gateway backup** ([#805](https://github.com/danielsmithdevelopment/ClawQL/pull/805) / [#245](https://github.com/danielsmithdevelopment/ClawQL/issues/245)) — `CLAWQL_ENABLE_PRIVACY_FILTER=1` second local redact after Presidio. Docs: [`docs/security/privacy-filter-local.md`](docs/security/privacy-filter-local.md).
- **Vertical Docker Compose stacks** ([#802](https://github.com/danielsmithdevelopment/ClawQL/pull/802) / [#251](https://github.com/danielsmithdevelopment/ClawQL/issues/251)) — healthcare / legal / education (+ lending).
- **HITL Label Studio pre-annotations** ([#802](https://github.com/danielsmithdevelopment/ClawQL/pull/802) / [#247](https://github.com/danielsmithdevelopment/ClawQL/issues/247)) — optional `tasks[].predictions`.
- **`convert_document` / `inspect_pdf`** ([#797](https://github.com/danielsmithdevelopment/ClawQL/pull/797)) — Firecrawl anydoc + pdf-inspector; Helm classifier / LangExtract sidecars + IDP docs/website updates.

#### Sync, Cloud Agent, inference, OpenBench, release tooling

- **`clawql sync ensure`** ([#755](https://github.com/danielsmithdevelopment/ClawQL/pull/755)) — auto-creates R2/S3 team vault buckets.
- **Cloud Agent e2e** ([#754](https://github.com/danielsmithdevelopment/ClawQL/pull/754), [#756](https://github.com/danielsmithdevelopment/ClawQL/pull/756), [#757](https://github.com/danielsmithdevelopment/ClawQL/pull/757)) — stdio MCP + R2 sync bootstrap; workspace `npx` fix; setup guide.
- **OpenBench + inference** ([#741](https://github.com/danielsmithdevelopment/ClawQL/pull/741), [#750](https://github.com/danielsmithdevelopment/ClawQL/pull/750), [#752](https://github.com/danielsmithdevelopment/ClawQL/pull/752)) — OpenBench tasks + CI A/B (skip-if-no-secret); BYOK / OpenRouter-first `clawql-inference` path.
- **Layer 0 immutable release pipeline** ([#743](https://github.com/danielsmithdevelopment/ClawQL/pull/743)) — `clawql-release` collect/manifest/publish/verify hardening; guide UX ([#747](https://github.com/danielsmithdevelopment/ClawQL/pull/747)).

#### Site / GTM / content

- **clawql.com agent readiness** ([#742](https://github.com/danielsmithdevelopment/ClawQL/pull/742), [#744](https://github.com/danielsmithdevelopment/ClawQL/pull/744)) — `.well-known` + Cloudflare edge; deploy restore.
- **IDP marketing + GTM** ([#760](https://github.com/danielsmithdevelopment/ClawQL/pull/760), [#753](https://github.com/danielsmithdevelopment/ClawQL/pull/753)) — `/idp` landing; standalone IDP GTM playbook.
- **Docs IA** ([#751](https://github.com/danielsmithdevelopment/ClawQL/pull/751), [#790](https://github.com/danielsmithdevelopment/ClawQL/pull/790), [#791](https://github.com/danielsmithdevelopment/ClawQL/pull/791)) — Plugins top-level nav; Aug 2026 rewrite pack; Cloudflare docs deploy fix.

### Changed

- **IDP tracking hygiene** ([#809](https://github.com/danielsmithdevelopment/ClawQL/pull/809), [#810](https://github.com/danielsmithdevelopment/ClawQL/pull/810)) — matrix + gap-closure mark **#241–#258** / OpenClaw **#227** shipped; epic [#259](https://github.com/danielsmithdevelopment/ClawQL/issues/259) checklist closed; remaining Partials (Stirling / Nextcloud queue / Coneshare / classifier promote) now **Shipped** via #810.
- **Team vault auto-push** ([#800](https://github.com/danielsmithdevelopment/ClawQL/pull/800)) — debounce **2s** + **30s** min interval; flush dirty writes on shutdown. Env: `CLAWQL_SYNC_AUTO_DEBOUNCE_MS`, `CLAWQL_SYNC_AUTO_PUSH_MIN_MS`.
- **Workspace + Helm** — all `clawql-*` packages and chart `appVersion` → **7.2.0** (`manifests/charts/clawql-mcp` **0.7.2**, operator **0.2.2**, idp **0.1.2**).
- **Dependency bumps** (Dependabot + fallout fix) — notably `@effect/platform`, `express-rate-limit`, `viem`, AWS/Smithy clients, `stripe`, `mppx`, `turbo`, `typescript-eslint`, `actions/setup-node` ([#725](https://github.com/danielsmithdevelopment/ClawQL/pull/725)–[#739](https://github.com/danielsmithdevelopment/ClawQL/pull/739), [#745](https://github.com/danielsmithdevelopment/ClawQL/pull/745)). TypeScript **7** Dependabot land was followed by main restore (#745); root remains on the supported TS 6 toolchain for this tag.

### Fixed

- **npm publish localPackExtras auth** — soft-fail `mcp-grpc-transport` / `mcp-api-adapter` publish when OIDC/NPM_TOKEN is unavailable (`ENEEDAUTH`) so `clawql-mcp` can still publish (own-cadence extras no longer abort the tag workflow).
- **MCP stdio / Cursor discovery** ([#799](https://github.com/danielsmithdevelopment/ClawQL/pull/799)) — quiet `dotenv` (`quiet: true`) so stdout banners do not corrupt JSON-RPC.
- **MCP stdio Ready latency** ([#799](https://github.com/danielsmithdevelopment/ClawQL/pull/799)) — default six-vendor `loadSpec()` warms after **Ready**.
- **mcp-api-adapter gRPC CallTool content** normalization for `/mcp` ([#796](https://github.com/danielsmithdevelopment/ClawQL/pull/796)).
- **Cloud Agent MCP under workspace npx** ([#757](https://github.com/danielsmithdevelopment/ClawQL/pull/757)).
- **Docs/landing deploys** after brace-expansion override ([#744](https://github.com/danielsmithdevelopment/ClawQL/pull/744), [#791](https://github.com/danielsmithdevelopment/ClawQL/pull/791)).

## [7.1.0] - 2026-07-20

Minor release on the **7.0 Agentic Gateway** line: **enterprise Ontology + OKF**, a full **payments** wave (credits, payouts, compensation, deduction), deep **Effect** platform wiring, and **GTM / docs** alignment. No intentional semver-major breaks vs **7.0.0**. Release notes: **[`RELEASE_NOTES_v7.1.0.md`](docs/release/RELEASE_NOTES_v7.1.0.md)**. Announcement drafts: **[`docs/announcements/archive/announcement-drafts-v7.1.0.md`](docs/announcements/archive/announcement-drafts-v7.1.0.md)**.

### Added

- **Enterprise Ontology (`clawql-ontology`) + OKF** — ADR [0009](docs/adr/0009-enterprise-ontology.md) / [0010](docs/adr/0010-cq-file-extensions.md); package lint/generate CLI; OKF-compatible `memory_ingest` frontmatter ([`docs/memory/okf.md`](docs/memory/okf.md)); CI **Ontology lint (examples)**; schema shipped in-package for standalone npm installs; Command Deck UX / decision-rationale docs.
- **Ontology essay gap-closure (band A + MEDIUM kinetic)** ([#720](https://github.com/danielsmithdevelopment/ClawQL/pull/720)) — fixture MCP plugin + packs; kinetic ATR/mandate/Transaction Sandbox; `.cqe` primary / dual-accept; `worm_ref` → `.cqk` vault notes; docs site **`/architecture/enterprise-ontology`** + CQ extension pages; essay backlog [`docs/ontology/essay-gap-closure.md`](docs/ontology/essay-gap-closure.md); `clawql release` ontology schema verify; doctor ontology checks.
- **Payments: prepaid credits + ACH/FC top-up** — grant ledger, Stripe Financial Connections / `us_bank_account` ([`docs/payments/credits-ach.md`](docs/payments/credits-ach.md)).
- **Payments: Connect payouts, live Base USDC, Ramp agentic cards, consumer off-ramp** — ([`docs/payments/payouts-ramp.md`](docs/payments/payouts-ramp.md)).
- **Payments: agent compensation (DAOS 2PC)** — stage/confirm deposit + cash-out MCP tools; FAILED WORM events; Coordinator stage-only port ([`docs/payments/agent-compensation.md`](docs/payments/agent-compensation.md)).
- **Payments: sync `DeductionService`** — hold/capture on inference; post-commit outbox / NATS ([`docs/payments/deduction-service.md`](docs/payments/deduction-service.md)).
- **Payments: Adyen + Tier-1 AP2 / ACP / PayPal** — enterprise Checkout + agentic commerce adapters.
- **Effect platform wave** — search/execute, memory ingest/recall, documents/IDP, automation (schedule/Argo), sandbox, ouroboros engines/loop/poller, payments audit DI, scoped dispose, fibers, OTel tracer bridge, plugin layer runtime, Zod/Effect schema edges.
- **Inference** — policy/manifest + pipeline locks, OTel/Langfuse/pgvector paths, runtime policy, GTM playbooks.
- **Team vault sync (`clawql sync`)** — R2 / S3 / GCS; auto push after `memory_ingest`; auto pull before `memory_recall`; Helm `teamSync.*`.
- **Codegraph ↔ memory** plugin wiring; lifelong memory traversal plan docs.
- **GTM / positioning** — Agentic Gateway + Zero-Trust Agentic Fabric narrative across README, landing, docs, inference GTM.

### Changed

- **`clawql-payments` export `./credits`** — alongside `./compensation` / `./payouts`.
- **npm publish order** — `clawql-payments` before `clawql-inference`.
- **`clawql-ontology` tsup** — shebang only on CLI entry.
- **Docs site** — Lighthouse/SEO/a11y polish; for-teams + agent-setup consolidation; IA hubs.
- **Workspace + Helm** — all `clawql-*` packages and chart `appVersion` → **7.1.0** (`manifests/charts/clawql-mcp` **0.7.1**).

### Fixed

- Post-merge hygiene: observability Langfuse `ENABLE_*` conflict markers; payments docs/MDX sync; entitlement test timeouts under heavier payments Effect layer.
- **Docker publish (dashboard)** — restore overnight `clawql-dashboard` GHCR builds ([#740](https://github.com/danielsmithdevelopment/ClawQL/pull/740)): `.dockerignore` exceptions for `.env.example` + vault catalog; `COPY` under `/app` for `prebuild` generators; keep nested `packages/clawql-api` deps **and** hoisted `/app/node_modules` for Next webpack; CI **Dashboard Docker smoke**.

## [7.0.0] - 2026-07-10

Major release: **ClawQL provides the Agentic Gateway as the Foundational Platform for Auditable Production AI** — opinionated default stack everywhere (npm + Helm), **vault-first defense in depth**, **ClawQL Operator** with provider-secret reconciliation, **npm package separation at 7.0.0**, observability ADR 0005, and consolidated IDP wave. Release notes: **[`RELEASE_NOTES_v7.0.0.md`](docs/release/RELEASE_NOTES_v7.0.0.md)**. Announcement drafts: **[`docs/announcements/archive/announcement-drafts-v7.0.0.md`](docs/announcements/archive/announcement-drafts-v7.0.0.md)**. Fabric architecture: **[`docs/architecture/zero-trust-agentic-fabric.md`](docs/architecture/zero-trust-agentic-fabric.md)**.

### Breaking

- **Helm default provider = npm default stack:** **`manifests/charts/clawql-mcp`** and **`values-docker-desktop.yaml`** now set **`provider: default`** (Cloudflare, GitHub, Slack, Linear, Notion, Onyx). Use **`provider: all-providers`** or **`helm --set provider=all-providers`** for the full IDP + every bundled vendor merge.
- **Legacy env aliases removed:** **`API_BASE_URL`**, **`OPENAPI_SPEC_URL`**, **`GOOGLE_DISCOVERY_URL`**, and merged preset **`google-top50`** are no longer accepted — use **`CLAWQL_API_BASE_URL`**, **`CLAWQL_SPEC_URL`**, **`CLAWQL_DISCOVERY_URL`**, and **`CLAWQL_PROVIDER=google`**.
- **Vault-backed secrets required by default:** **`secretSourcing.requireVaultBackedSecrets: true`** (default) fails render without **`envFromSecret`** / **`envFromSecrets`**. Set **`false`** only in lab overlays that accept non-Vault env sourcing.
- **`CLAWQL_DISABLE_HTTP_METRICS` removed:** use **`CLAWQL_ENABLE_HTTP_METRICS=0`** to opt out of **`GET /metrics`** (default on when unset).

### Added

- **npm distribution — separate `clawql-*` packages (7.0.0):** All horizontal workspace packages aligned to **`7.0.0`** with `publishConfig`; **`clawql-mcp`** uses registry semver dependencies instead of **`bundledDependencies`**. Publish order: [`scripts/release/npm-publish-order.json`](scripts/release/npm-publish-order.json); smoke: [`scripts/dev/test-npm-pack-install.sh`](scripts/dev/test-npm-pack-install.sh). **Not published to npm yet.**
- **Observability ADR 0005** — Langfuse default work-trace store, bundled/external/minimal profiles ([#252](https://github.com/danielsmithdevelopment/ClawQL/issues/252)); implementation plan [`docs/observability/7.0-observability-profiles-plan.md`](docs/observability/7.0-observability-profiles-plan.md).
- **Docs site:** **`/vision/ecosystem`**, **`/getting-started/clawql-release-mvp`**; shared doc link rewriter for generated MDX; consolidated nav.
- **`CLAWQL_ENABLE_LOKI_PUSH=0`** — opt out of audit Loki push when **`CLAWQL_LOKI_PUSH_URL`** is set.
- **Layer 0 MVP — `clawql-release`**: `clawql release init|collect|manifest|publish|verify` builds manifest **v0.1** with git commit, npm tarball + CycloneDX SBOM SHA-256, GHCR image digests, and **Merkle root** (`clawql-core`); output under `releases/vX.Y.Z/`. **`clawql doctor --smoke`** verifies the bundle when present; **`CLAWQL_RELEASE_MANIFEST`** enables verify-at-startup for MCP. Package: `packages/clawql-release`. Docs: [`docs/getting-started/clawql-release-mvp.md`](docs/getting-started/clawql-release-mvp.md). Arweave permanent anchor deferred.
- **Add any source from URL** — `clawql sources add <url>` with auto-detect for OpenAPI, Google Discovery, GraphQL SDL/introspection, gRPC `.proto`, and MCP HTTP endpoints; persisted in **`~/.ClawQL/sources.json`** and merged into MCP `search`/`execute` on startup.
- **MCP and CLI as source types** — proxy remote MCP tools and wrap local CLI commands as searchable operations (`protocolKind` **`mcp`** / **`cli`**).
- **Harness wrappers** — `clawql claude`, `clawql codex`, `clawql cursor`, `clawql opencode` write harness-specific MCP config and launch the agent binary on PATH.
- **One-line install** — `curl -fsSL https://clawql.com/install | bash` (`scripts/install.sh`, served from the docs site).
- **ClawQL Desktop (macOS, Windows, Linux):** Electron app (`apps/desktop/`) bundling the dashboard — local **Provider secrets** (`~/.ClawQL/vault/providers.json`), **Agent Chat** via OpenClaw bridge, and **Custom sources** UI; `npm run dist:mac|dist:win|dist:linux`. Design: [`docs/design/clawql-desktop-macos.md`](docs/design/clawql-desktop-macos.md).
- **Opinionated default bundled stack** ([#528](https://github.com/danielsmithdevelopment/ClawQL/pull/528)): bare `npx clawql-mcp` loads **Cloudflare, GitHub, Slack, Linear, Notion, Onyx**; **`CLAWQL_PROVIDER=all-providers`** remains explicit opt-in for every vendor + Google top-50 + AWS top-50.
- **AWS top-50 bundled preset** ([#528](https://github.com/danielsmithdevelopment/ClawQL/pull/528)): SigV4 **`execute`**, manifest under `providers/aws/`, onboarding [`docs/providers/aws-onboarding.md`](docs/providers/aws-onboarding.md).
- **Notion bundled provider**: official OpenAPI; **`NOTION_API_TOKEN`** auth; onboarding [`docs/providers/notion-onboarding.md`](docs/providers/notion-onboarding.md).
- **Plugins docs site**: `docs/plugins/*.md` → `/plugins` hub + per-slug pages.
- **Init walkthrough (Phase 2)**: `clawql` CLI — **`init`**, **`doctor`**, **`mcp-config`**; local **`~/.ClawQL/vault/providers.json`** (HashiCorp KV shape); MCP loads vault at startup; [local-provider-vault.md](docs/getting-started/local-provider-vault.md).
- **Onboarding Tier 1**: `clawql secrets list|set` (hidden token input), `clawql doctor --smoke`, `clawql mcp-config --write cursor|claude-desktop`, HashiCorp Vault auto-detect on init, MCP startup stderr summary.
- **Onboarding Tier 2**: `clawql onboard` end-to-end walkthrough; docs/agent-setup aligned to **7.0.0** and Tier 1 CLI commands.
- **ClawQL Operator scaffold (opt-in)**: `ClawQLInstance` tier presets, continuous reconcile Deployment, MCP rollout on tier-spec change, **`ProviderSecretsReady`** auth reconciliation (default-stack keys; full IDP vault catalog when **`documents.enabled`**), `clawql operator status`, `make local-k8s-up` operator install ([#255](https://github.com/danielsmithdevelopment/ClawQL/issues/255), [#479](https://github.com/danielsmithdevelopment/ClawQL/pull/479)).
- **Lending vertical Docker Compose** ([#251](https://github.com/danielsmithdevelopment/ClawQL/issues/251)): **`docker/compose/lending.compose.yml`** — ClawQL MCP + Docling + reference classifier + LangExtract (demo) + Label Studio CE; env template **`lending.env.example`**; guide **[`docker/compose/README.md`](docker/compose/README.md)**; `make compose-lending-config-test`.
- **Docling Helm reference deployment + classifier** ([#248](https://github.com/danielsmithdevelopment/ClawQL/issues/248)): opt-in **`documentPipeline.docling`**, **`DOCLING_BASE_URL`** wiring, MCP **`classify_document`** when **`CLAWQL_ENABLE_IDP_CLASSIFIER=1`**; reference classifier HTTP sample; **`DEFAULT_IDP_PIPELINE`** Docling layout-parse hop.
- **LangExtract extraction layer** ([#246](https://github.com/danielsmithdevelopment/ClawQL/issues/246)): MCP **`extract_document`** when **`CLAWQL_ENABLE_LANGEXTRACT=1`**; reference Python sidecar, threat model, onboarding doc.
- **Vault default provider secrets** ([#241](https://github.com/danielsmithdevelopment/ClawQL/issues/241)): default **`envFromSecret: clawql-provider-env`**, full IDP provider KV catalog, Helm **`secretSourcing.externalSecrets`**, expanded **`import-dotenv-to-vault`**, docs **[`docs/deployment/vault-provider-secrets.md`](docs/deployment/vault-provider-secrets.md)**.
- **Dashboard Vault UI for provider secrets** ([#242](https://github.com/danielsmithdevelopment/ClawQL/issues/242)): **Provider secrets** panel — friendly labels for all provider keys, Vault **`clawql/providers`** read/write, Kubernetes Secret sync + rollout restart.
- **KEDA NATS JetStream worker** ([#257](https://github.com/danielsmithdevelopment/ClawQL/issues/257)): optional `nats.worker` Deployment + `nats.keda` ScaledObject; docs **[`docs/deployment/nats-keda-worker.md`](docs/deployment/nats-keda-worker.md)**.
- **IDP pipeline runner** ([#307](https://github.com/danielsmithdevelopment/ClawQL/issues/307)): MCP **`run_idp_pipeline`** when **`CLAWQL_ENABLE_IDP_PIPELINE=1`**; docs **[`docs/mcp/idp-pipeline-runner.md`](docs/mcp/idp-pipeline-runner.md)**.
- **NATS JetStream workflow events** ([#254](https://github.com/danielsmithdevelopment/ClawQL/issues/254), [#127](https://github.com/danielsmithdevelopment/ClawQL/issues/127)): opt-in publish/consumer for HITL/workflow lifecycle.
- **Langfuse eval → Ouroboros** ([#250](https://github.com/danielsmithdevelopment/ClawQL/issues/250)): **`CLAWQL_ENABLE_LANGFUSE_EVAL=1`** + **`CLAWQL_ENABLE_OUROBOROS=1`** — webhook + **`ouroboros_propose_seed_revision_from_eval`**.
- **7.0 defaults:** Getting started + Operations guide cover default stack, Vault-backed secrets, and Helm/operator paths (formerly `clawql-7-setup-guide.md` / migration page).
- **Phase 1 exit (7.0.0 finalized):**
  - **`clawql-auth`** — gateway `noAuth`/`apiKey`, ATR claims, provider credential headers; HTTP MCP middleware when `CLAWQL_AUTH_MODE=apiKey`.
  - **`clawql-pageindex`** — MIT vectorless hierarchical indexing; `pageindex_build_tree`, `pageindex_traverse`, `pageindex_synthesize`, `pageindex_get_content` (default on; `CLAWQL_ENABLE_PAGEINDEX=0` to hide).
  - **Presidio gateway hooks** — `CLAWQL_ENABLE_PRESIDIO=1` redacts `execute` responses, `memory_ingest`, and `ingest_external_knowledge` markdown.
  - **Tier 1 Docker Compose** — `docs/examples/clawql-local-docker-compose` (bootstrap, MCP + Tika + Gotenberg + Paperless + memory); `make compose-tier1-config-test`.

### Changed

- **Multi-spec HTTP**: `/graphql` is not mounted in merged multi-spec mode (MCP `search`/`execute` unchanged).
- **First-run docs**: README, getting-started, quickstart, install, and Helm defaults aligned to default stack vs `all-providers`.
- **Plugin model/registry docs**: Phase 2 `onRegister` status updated (July 2026).
- **HITL docs:** **`docs/mcp/hitl-label-studio.md`** is the operator guide; **`docs/plugins/hitl-label-studio.md`** is a short plugin index stub.
- **Helm / vault docs:** default stack references updated from **6.4.x** to **7.0.x**.

### Fixed

- **`loadSpec()` cache race** after `resetSpecCache()` — generation counter in spec loader ([#528](https://github.com/danielsmithdevelopment/ClawQL/pull/528)).
- **HTTP test stability** on CI — fast app opts, sql.js warmup, describe-level timeouts ([#528](https://github.com/danielsmithdevelopment/ClawQL/pull/528)).

## [6.4.1] - 2026-07-03

Patch release: fixes **broken npm and Docker distribution** for **`clawql-mcp@6.4.0`** — fresh **`npm install`** and **`docker pull`** failed without cloning and building from source. **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.8** with **`appVersion` `6.4.1`**. Release notes: **[`RELEASE_NOTES_v6.4.1.md`](docs/release/RELEASE_NOTES_v6.4.1.md)**.

### Fixed

- **npm + Docker distribution** ([#477](https://github.com/danielsmithdevelopment/ClawQL/pull/477)): **`clawql-mcp`** npm tarball **bundles** all **`clawql-*`** workspace packages with compiled **`dist/`**; **`prepack`** runs **`npm run build`** before pack; **`docker/Dockerfile`** runtime copies the full **`packages/`** tree; CI smokes **`scripts/dev/test-npm-pack-install.sh`** and **`scripts/dev/test-docker-mcp-workspace-deps.sh`**.

## [6.4.0] - 2026-07-01

Minor release: **plugin Phase 2 (MCP registration)** for Memory, Documents, Automation (Argo **`workflow`** + **`argocd`**), Sandbox (Kata in-cluster), and Ouroboros; **eight-vendor IDP** merge (Docling, Nextcloud, ConeShare); full **Argo Workflows** control plane (wait, suspend/resume, cron, artifacts, notify-on-wait); **`loadSpec()` coalesce** for test stability. **No intentional MCP contract breaks** — same tool names and env gates; default **`all-providers`** merge is larger when documents are on. **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.7** with **`appVersion` `6.4.0`**. Release notes: **[`RELEASE_NOTES_v6.4.0.md`](docs/release/RELEASE_NOTES_v6.4.0.md)**.

### Added

- **Horizontal plugins via `onRegister`:** **`MemoryPlugin`**, **`DocumentsPlugin`**, **`AutomationPlugin`**, **`SandboxPlugin`**, **`OuroborosPlugin`** register MCP tools through **`PluginRegistry`** ([#448](https://github.com/danielsmithdevelopment/ClawQL/pull/448), [#449](https://github.com/danielsmithdevelopment/ClawQL/pull/449), [#452](https://github.com/danielsmithdevelopment/ClawQL/pull/452)).
- **Argo Workflows `workflow` MCP tool** ([#243](https://github.com/danielsmithdevelopment/ClawQL/issues/243), [#451](https://github.com/danielsmithdevelopment/ClawQL/pull/451)–[#459](https://github.com/danielsmithdevelopment/ClawQL/pull/459)): **`CLAWQL_ENABLE_WORKFLOW=1`**; submit / get / wait / list / logs / suspend / resume / delete / **`submit_cron`** / **`artifacts`**; Helm **`enableWorkflow`** + **`workflow.rbac`**; vault daily digest template under **`infra/gitops/argo-workflows/`**; optional Slack notify on terminal **`wait`** ([#455](https://github.com/danielsmithdevelopment/ClawQL/pull/455)); HITL webhook auto-**`resume`** ([#458](https://github.com/danielsmithdevelopment/ClawQL/pull/458)).
- **Argo CD `argocd` MCP tool** ([#244](https://github.com/danielsmithdevelopment/ClawQL/issues/244), [#459](https://github.com/danielsmithdevelopment/ClawQL/pull/459)): **`CLAWQL_ENABLE_ARGO_CD=1`** — Application get/list/sync via Kubernetes CRD API; Helm **`argocd`** RBAC values; operator guide [`docs/mcp/argocd-tool.md`](docs/mcp/argocd-tool.md).
- **Sandbox Kata backend:** **`clawql-sandbox`** — in-cluster **`auto`** prefers **Kata** → Docker → bridge → Seatbelt; Helm **`sandboxKata`** RBAC ([#449](https://github.com/danielsmithdevelopment/ClawQL/pull/449)).
- **IDP collaboration:** bundled **nextcloud** + **coneshare** in default **`all-providers`** when documents on; **`CLAWQL_ENABLE_CONESHARE=1`** webhook path ([#434](https://github.com/danielsmithdevelopment/ClawQL/pull/434)).
- **Docling provider** ([#248](https://github.com/danielsmithdevelopment/ClawQL/issues/248)): bundled **`docling`** in **`BUNDLED_DOCUMENT_VENDOR_IDS`**; **`DOCLING_BASE_URL`** / **`DOCLING_API_KEY`**; curated Docling Serve v1 OpenAPI.
- **Lending W-2 sample pack** ([#253](https://github.com/danielsmithdevelopment/ClawQL/issues/253)): Argo **`WorkflowTemplate`**, Label Studio config, OpenClaw prompt, synthetic fixture under **`docs/examples/idp/lending-w2/`**.
- **Ouroboros plugin glue** moved to **`packages/clawql-ouroboros/src/glue/`**; Postgres pool shutdown owned by plugin **`onTeardown`**.
- **CI / smoke:** Helm template assertions for workflow + Argo CD RBAC ([#456](https://github.com/danielsmithdevelopment/ClawQL/pull/456)); optional **kind** + Argo Workflows integration script ([#459](https://github.com/danielsmithdevelopment/ClawQL/pull/459)); Argo smoke runbook [`infra/gitops/argo-workflows/SMOKE.md`](infra/gitops/argo-workflows/SMOKE.md).

### Changed

- **`buildMcpPlugins()`** composes horizontal plugins from **`clawql-api-adapters.ts`**; **`tools.ts`** retains core tools + HITL only.
- **Default `all-providers` merge** includes **docling**, **nextcloud**, and **coneshare** when **`CLAWQL_ENABLE_DOCUMENTS`** is on (default).
- **In-cluster sandbox:** unset **`CLAWQL_SANDBOX_BACKEND`** defaults to **`auto`** (Kata-first) instead of bridge-only.
- **`resetClawqlApiForTests()`** runs plugin **`onTeardown`**; **`loadSpec()`** coalesces concurrent loads (Vitest teardown stability on Node 24/25).

### Fixed

- **Docker `npm ci`:** workspace **`package.json`** COPY layers for **`clawql-sandbox`** ([#449](https://github.com/danielsmithdevelopment/ClawQL/pull/449)).
- **Webhook rate limits** on ConeShare route ([#434](https://github.com/danielsmithdevelopment/ClawQL/pull/434)).
- **Helm CI:** workflow template assertions aligned with **`fullnameOverride`** ([#456](https://github.com/danielsmithdevelopment/ClawQL/pull/456)).

### Documentation

- **`docs/mcp/workflow-tool.md`**, **`docs/mcp/argocd-tool.md`**, **`docs/design/workflow-tool-argo.md`** (ADR 0004 blueprint aligned with shipped state, [#450](https://github.com/danielsmithdevelopment/ClawQL/pull/450)); plugin registry and configuration tiers updated for **`workflow`**, **`argocd`**, Kata sandbox, and shipped plugins.
- **`docs/providers/docling-onboarding.md`**, **`docs/runbooks/fine-tuned-classifier.md`**, **`docs/examples/idp/lending-w2/`** ([#248](https://github.com/danielsmithdevelopment/ClawQL/issues/248), [#253](https://github.com/danielsmithdevelopment/ClawQL/issues/253)); IDP matrix refresh ([#254](https://github.com/danielsmithdevelopment/ClawQL/issues/254) partial).
- IDP Platform + DAOS v2.7 documentation suite ([#445](https://github.com/danielsmithdevelopment/ClawQL/pull/445)).

## [6.3.0] - 2026-06-02

Minor release: **monorepo modularization phases 2–9** — workspace packages **`clawql-core`**, **`clawql-api`**, **`clawql-memory`**, **`clawql-documents`**, **`clawql-automation`** with thin **`src/`** shims; **`search`/`execute`** on Effect-TS via **`createClawQLApi()`**; **`PanguardProxyPlugin`**; plugin model + registry docs and **`/reference/plugins`** on docs.clawql.com. **No intentional MCP tool or env-flag breaks** — same **`search`**, **`execute`**, **`memory_*`**, optional tools behind existing **`CLAWQL_ENABLE_*`** gates. **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.6** with **`appVersion` `6.3.0`**. Release notes: **[`RELEASE_NOTES_v6.3.0.md`](docs/release/RELEASE_NOTES_v6.3.0.md)**.

### Added

- **Workspace packages (phases 2–9, [#306](https://github.com/danielsmithdevelopment/ClawQL/issues/306)):** **`clawql-core`** (audit, Merkle, Cuckoo, `Plugin` types), **`clawql-api`** (spec load/search, REST/GraphQL/gRPC execute, `createClawQLApi()`, provider registry), **`clawql-memory`** (vault, `memory.db`, ingest/recall, embeddings), **`clawql-documents`** (external ingest scaffold), **`clawql-automation`** (schedule worker + Slack notify). Ground truth: [`docs/design/modularization-implementation-status.md`](docs/design/modularization-implementation-status.md).
- **Effect-TS gateway path:** MCP **`search`** / **`execute`** delegate through **`getClawqlApi().run(Effect…)`** (`SearchService` / `ExecuteService` Layers) — [#401](https://github.com/danielsmithdevelopment/ClawQL/pull/401), [#423](https://github.com/danielsmithdevelopment/ClawQL/pull/423)–[#430](https://github.com/danielsmithdevelopment/ClawQL/pull/430).
- **`PanguardProxyPlugin`:** first-class **`mcp-proxy`** plugin with **`beforeCallTool`** chokepoint ([#308](https://github.com/danielsmithdevelopment/ClawQL/issues/308), [#272](https://github.com/danielsmithdevelopment/ClawQL/issues/272)).
- **Turborepo:** `turbo.json` + workspace build order for extracted packages.
- **Documentation:** plugin model, plugin registry, implementation-status sync across vision docs; docs site **[`/reference/plugins`](https://docs.clawql.com/reference/plugins)** ([#431](https://github.com/danielsmithdevelopment/ClawQL/pull/431)).

### Changed

- **Internal layout:** business logic moved into **`packages/*`**; **`src/tools.ts`** remains MCP registration transport; **`configureNotifyDeps`** wires automation notify from transport ([#430](https://github.com/danielsmithdevelopment/ClawQL/pull/430)).
- **Docker:** Dockerfiles copy workspace **`package.json`** files before **`npm ci`** for modularization builds.
- **Docs site:** information architecture revamp, hub pages, synced vision/enablement/modularization bodies ([#420](https://github.com/danielsmithdevelopment/ClawQL/pull/420)).

### Documentation

- **[`docs/design/clawql-plugin-model.md`](docs/design/clawql-plugin-model.md)** — horizontal packages becoming plugins.
- **[`docs/reference/clawql-plugin-registry.md`](docs/reference/clawql-plugin-registry.md)** — shipped vs planned plugin registry.
- Deployment guide, package READMEs, contributor spec, and memory docs aligned with phases 1–9 shipped state.

## [6.2.1] - 2026-05-19

Patch release: **`fetch-provider-specs`** hardening (Paperless `/api/schema/` validation, **Paperless-ngx ≥ 2.15** guidance, in-cluster HTTP diagnostics, **Gotenberg** pinned upstream OpenAPI when `/openapi.json` is absent), **Helm** Paperless default image **2.15.0** and removal of ineffective **`PAPERLESS_API_TOKEN`** injection into the Paperless container, **full bundled** **Tika**/**Gotenberg** OpenAPI surfaces, refreshed pinned public and live-fetched provider specs (**Onyx** `operationId` alignment for **`knowledge_search_onyx`** / Ouroboros ingest), **Istio** `*.localhost` provider VirtualServices when Stirling exists (not gated on full stack), **`execute`** multipart **`fileEncoding: base64`**, consolidated **dependency** and **OSV** updates, and **OpenTelemetry** **2.7.x** + OTLP exporter **0.218**. **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.5** with **`appVersion` `6.2.1`**. Release notes: **[`RELEASE_NOTES_v6.2.1.md`](docs/release/RELEASE_NOTES_v6.2.1.md)**.

### Fixed

- **`npm run fetch-provider-specs` (Paperless):** validate OpenAPI bodies (strip YAML `---`, detect `openapi: 3`), clearer errors when the cluster returns **302** or **Paperless before v2.15** (no `/api/schema/`), in-cluster `curl` reports HTTP status and no longer uses `-f` on empty 302 bodies.
- **Helm document pipeline:** default **Paperless** image tag **2.15.0** (first release exposing `/api/schema/`); stop injecting **`PAPERLESS_API_TOKEN`** into the Paperless pod (upstream does not consume that env var).
- **`execute` (multipart):** honor **`fileEncoding: base64`** with **`fileFileName`** / **`fileFilename`** for binary parts (MCP JSON tool args).
- **Supply chain (OSV):** bump **`brace-expansion`** override to **5.0.6** and **`ws`** to **8.20.1** (root + apps/docs/dashboard overrides).

### Added

- **Gotenberg spec pin:** when the live server has no `/openapi.json`, the fetch script downloads pinned **`docs/openapi.yaml`** (default Gotenberg **v7.10.0**; override **`GOTENBERG_OPENAPI_PIN_URL`**).

### Changed

- **Bundled OpenAPI:** **Tika** is a full JAX-RS surface spec for **2.9.x**; **Gotenberg** vendors upstream **v7.10.0** full OpenAPI (aligned with **v8** `/forms/*` routes). Refreshed **paperless**, **stirling**, **onyx**, **sentry**, **GitHub**, **Cloudflare**, and **Google discovery** artifacts from fetch scripts where applicable. **Onyx** upstream `operationId` values now drive **`knowledge_search_onyx`** (**`handle_send_search_message`**) and Ouroboros post-Paperless ingest (**`upsert_ingestion_doc`**); legacy **`onyx_send_search_message`** is still resolved when present in an older spec.
- **`scripts/kubernetes/local-k8s-docker-desktop.sh`:** apply provider **`*.localhost`** VirtualServices whenever **Stirling** is present (partial document stack), with comment clarifying Helm **providerIngress** vs Istio routing.
- **Dependencies:** consolidated Dependabot bumps (pg, graphql, yaml, vitest, eslint, tsx, typescript-eslint, `@grpc/proto-loader`, jose, GitHub Actions pins for CodeQL / Cosign / TruffleHog). **protobufjs** **7.6.0** (override + lock patch for `google-proto-files` nested copy). **OpenTelemetry** SDK/resources/trace **2.7.x** + OTLP HTTP exporter **0.218** (`resourceFromAttributes` / `defaultResource` in `otel-tracing.ts`). **@types/node** **25.x**. Zod pinned at **4.3.6** (MCP SDK tool schemas incompatible with **4.4.x** for now).

## [6.2.0] - 2026-05-12

Minor release: **MCP gRPC** defaults for large tool payloads (**`mcp-grpc-transport` `0.2.0`** — default **64 MiB** gRPC send/receive limits, **`callToolServerStreamingGrpc`** + helpers), **Helm** **`enableGrpc`** / **`grpcMaxMessageLength`**, REST **`execute`** query handling and HTTP body limits, and docs-site **Next.js 16.2.6** supply-chain alignment. **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.4** with **`appVersion` `6.2.0`**. Release notes: **[`RELEASE_NOTES_v6.2.0.md`](docs/release/RELEASE_NOTES_v6.2.0.md)**.

### Added

- **MCP gRPC defaults for heavy `execute`:** Helm **`enableGrpc: true`** and **`grpcMaxMessageLength`** (injects **`GRPC_MAX_MESSAGE_LENGTH`**); **`mcp-grpc-transport`** merges default **64 MiB** send/receive limits in **`maybeStartGrpcMcpServer`**. New **`callToolServerStreamingGrpc`** (+ helpers) for protobuf **`CallTool`** clients; **`scripts/dev/run-tika-parse-resume-once.ts`** defaults to **`CLAWQL_MCP_TRANSPORT=grpc`**.

### Documentation

- **GHCR — public image pulls:** **`docker/README.md` § GHCR visibility** now states GitHub’s published Packages API has **no container-visibility `PATCH`** (HTTP **404**); **Public** is set in Package settings / org defaults. Cross-links in **`docs/security/golden-image-pipeline.md`**, **`docs/security/image-signature-enforcement.md`**, **`README.md`**, **`docs/readme/deployment.md`**, **`docs/README.md`** index; **`make ghcr-packages-public`** documented as **GET**-only audit.

### Fixed

- **GHCR automation was a no-op:** GitHub’s **`github/rest-api-description`** OpenAPI lists **zero** **`PATCH`** routes under **`…/packages/`** for container packages — the old **`gh api --method PATCH … -f visibility=public`** steps always returned **HTTP 404**. Removed those steps from **[`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml)**; kept anonymous **`skopeo inspect`** gates. Repurposed **`scripts/github/set-clawql-ghcr-packages-public.sh`** to **GET** visibility and exit **1** unless every **`clawql-*`** container is **`public`**; dropped misleading **`GH_PACKAGES_VISIBILITY_TOKEN`** **`PATCH`** narrative from docs and CI hints.
- **REST `execute`:** only append **declared** OpenAPI query parameters (avoids oversized URLs / **414** on servers that reject undeclared query keys).
- **Streamable HTTP:** configurable JSON body size via **`CLAWQL_MCP_JSON_BODY_LIMIT`** for large MCP payloads.

### Changed

- **Helm:** **`enableGrpc`** defaults to **`true`**; **`grpcMaxMessageLength`** injects **`GRPC_MAX_MESSAGE_LENGTH`** for large tool results over gRPC MCP.
- **`execute` tooling:** REST-first for **`application/octet-stream`** upstreams; tool descriptions note gRPC where relevant.

### Dependency

- **`mcp-grpc-transport`** **`^0.2.0`** (streaming **`CallTool`** client helpers; default gRPC message size merge in **`maybeStartGrpcMcpServer`**).

## [6.1.0] - 2026-05-06

Minor release: defense-in-depth **Helm** (**HashiCorp Vault** subchart, **`secretSourcing`** guards, optional **env dashboard** + **Kyverno** image verification), **Panguard MCP bridge** at the edge (**optional JWT**, unary **gRPC** delegation), **Istio** desktop ingress **LoadBalancer** + **MCP** path routing, **egress** ServiceEntry allowlists, **Kata** / **gVisor** runtime class + **Kyverno** policy, **Gitleaks** + **TruffleHog** history scanning, optional **`CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE`** for Streamable HTTP (`src/server-http.ts`), and npm **11** / **Node 25** lockfile alignment for **`npm ci`**. **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.3** with **`appVersion` `6.1.0`**. Release notes: **[`RELEASE_NOTES_v6.1.0.md`](docs/release/RELEASE_NOTES_v6.1.0.md)**.

### Fixed

- **TruffleHog scheduled scan:** **`--exclude-paths`** must reference a filter **file** (`.github/trufflehog-exclude-paths.txt`); passing `^providers/` inline made TruffleHog try to open that path and exit **1** ([#304](https://github.com/danielsmithdevelopment/ClawQL/pull/304)).
- **CI / npm:** root **`package-lock.json`** includes the **`panguard-mcp-bridge`** workspace link for **`npm ci`** on **Node 25** / npm **11** ([#303](https://github.com/danielsmithdevelopment/ClawQL/pull/303)).

### Maintenance

- **GitHub — defense-in-depth / ops tracking:** Closed **[#155](https://github.com/danielsmithdevelopment/ClawQL/issues/155)** after refreshing the body to match shipped **Istio** (ambient/sidecar) + **Kiali** + local observability (`scripts/kubernetes/install-istio-docker-desktop.sh`); remaining work split to **[#296](https://github.com/danielsmithdevelopment/ClawQL/issues/296)** (non-lab single-install / umbrella + **[#255](https://github.com/danielsmithdevelopment/ClawQL/issues/255)**), **[#297](https://github.com/danielsmithdevelopment/ClawQL/issues/297)** (example L7 **`AuthorizationPolicy`**), **[#298](https://github.com/danielsmithdevelopment/ClawQL/issues/298)** (mesh day-two runbook). Closed **[#156](https://github.com/danielsmithdevelopment/ClawQL/issues/156)** (OSV + Trivy + Syft + golden-image publish path already shipped; follow-ups **#202–#204**). Closed **[#283](https://github.com/danielsmithdevelopment/ClawQL/issues/283)** (Gitleaks pre-commit + CI **`secret-scan`**, **`trufflehog-scheduled.yml`**, Harbor / SBOM docs). Closed **[#274](https://github.com/danielsmithdevelopment/ClawQL/issues/274)** (Kata / gVisor **`RuntimeClass`**, Kyverno **`runtimeClassPolicy`**, **`docs/security/runtime-class-containment.md`**).
- **GitHub — Panguard bridge:** Closed **[#292](https://github.com/danielsmithdevelopment/ClawQL/issues/292)** (optional JWT / ATR-shaped claim gate at **`clawql-panguard-mcp-bridge`**) and **[#293](https://github.com/danielsmithdevelopment/ClawQL/issues/293)** (unary **gRPC** delegation + sanitized stdio env + **`e2e-direct-shim`** / **`spawnSync`** integration path), completing the **[#272](https://github.com/danielsmithdevelopment/ClawQL/issues/272)** MCP proxy / **Panguard** bridge follow-ups.

### Security

- **Secret scanning:** mandatory **Gitleaks** job **`secret-scan`** in **`.github/workflows/ci.yml`**, **`.pre-commit-config.yaml`**, and **`.gitleaks.toml`**; **`.github/workflows/trufflehog-scheduled.yml`** for git history (**`providers/`** excluded via **`.github/trufflehog-exclude-paths.txt`**). **Harbor** / private-registry consumption guidance in **`docs/security/golden-image-pipeline.md`** and **`docs/security/README.md`** ([#283](https://github.com/danielsmithdevelopment/ClawQL/issues/283)).
- **npm supply chain:** **`ip-address`** pinned to **10.1.1** (overrides + lockfile) for OSV advisory **GHSA-v2v4-37r5-5v8g**.
- **Panguard MCP bridge — optional JWT gate:** **`packages/panguard-mcp-bridge/src/jwt-gate.ts`** behind **`CLAWQL_MCP_JWT_ENABLED`** (JWKS, PEM public key, or **HS256** for dev/tests only; **`iss`/`aud`**; **`CLAWQL_MCP_JWT_ATR_CLAIM`** default **`atr`** for a minimal ATR-shaped claim). MCP **HTTP**: path middleware, **401** with JSON-RPC **-32001**; **gRPC**: **`ServerInterceptor`**, **`UNAUTHENTICATED`**, **`grpc.health.v1.Health`** skipped (**`jose`** + **`@grpc/grpc-js`** on the bridge package). Tests **`jwt-gate.test.ts`**; docs **`docs/security/mcp-proxy-jwt-atr.md`** (bridge section) and **`packages/panguard-mcp-bridge/README.md`** ([#292](https://github.com/danielsmithdevelopment/ClawQL/issues/292)).

### Added

- **Helm bundled env dashboard (Vault-first):** optional **`dashboard`** workload + **Ingress** (local **`http://clawql.localhost`** on docker-desktop overlay), **Kyverno** **`verifyImages`** entry for **`ghcr.io/.../clawql-dashboard`**, **`CLAWQL_DASHBOARD_*`** env for in-cluster Vault/exec wiring; bundled docs UI host **`http://docs.localhost`**; **`scripts/kubernetes/smoke-localhost-uis.sh`**, **`npm run import-dotenv-to-vault`**, and website guide **`/dashboard-kubernetes`** ([#302](https://github.com/danielsmithdevelopment/ClawQL/pull/302)).
- **Helm `mcpProxy`:** optional MCP edge **Deployment** (**`nginx`** or **`custom`**), **Service** (HTTP + gRPC), optional **PrometheusRule** SLO; **`clawql-panguard-mcp-bridge`** image (**`docker/panguard-mcp-bridge/Dockerfile`**, **`packages/panguard-mcp-bridge`**), example **`values-mcp-proxy-panguard-bridge.example.yaml`**, CI/docker-publish smoke for the bridge. **`mcp-grpc-transport`:** gRPC **`Session`** path for per-session delegate tools. Docs: **`docs/security/mcp-proxy-jwt-atr.md`**, **`docs/integrations/panguard-http-grpc-bridge.md`**, **`docs/integrations/panguard-kubernetes.md`** ([#272](https://github.com/danielsmithdevelopment/ClawQL/issues/272)).
- **`clawql-panguard-mcp-bridge` unary gRPC MCP + integration E2E:** with **`ENABLE_GRPC`**, one shared inner **`stdio`** client delegates unary MCP on the **`McpServer`** while sessions keep their own **`stdio`** client; **`maybeStartGrpcMcpServer`** accepts optional **`interceptors`** from the JWT gate; shutdown closes the unary inner client. **`envForStdioChild`** sanitizes shim subprocess env (**`getDefaultEnvironment()`** + allowlist so **Vitest** / **`NODE_OPTIONS`** do not leak into **`npx`** / shim spawns). **`CLAWQL_BRIDGE_DIRECT_SHIM`** skips **Panguard** for CI-style chains (**documented**, non‑prod). **`scripts/e2e-direct-shim.mjs`** exercises **HTTP → bridge → direct shim → upstream** under plain **Node**; **`gateway-integration.test.ts`** runs it with **`spawnSync`** (Vitest + nested stdio was unreliable); **`npm run test:e2e -w panguard-mcp-bridge`**. Streamable **`client.close()`** is raced with a **5s** timeout so the process exits; then **`closeAllConnections`** / **`process.exit(0)`**. **`docs/integrations/panguard-http-grpc-bridge.md`** updated ([#293](https://github.com/danielsmithdevelopment/ClawQL/issues/293)).
- **Helm `istio.egressAllowlist`:** optional **ServiceEntry** allowlist for HTTPS egress (optional **Gateway**/**VirtualService** via **`istio-egressgateway`**); **`install-istio-docker-desktop.sh`** and docker-desktop Istio values aligned ([#275](https://github.com/danielsmithdevelopment/ClawQL/issues/275)).
- **Runtime containment:** **`security.kata`** (MCP **`runtimeClassName`**) and **`kyverno.runtimeClassPolicy`** (namespace-tier **Kata** vs **gVisor** **`ClusterPolicy`**); **`docs/security/runtime-class-containment.md`** ([#274](https://github.com/danielsmithdevelopment/ClawQL/issues/274)).

### Documentation

- **Helm `vault` vs secrets manager ([#161](https://github.com/danielsmithdevelopment/ClawQL/issues/161)):** Chart header + Obsidian **`vault`** comments, **`deployment`** template note, **`manifests/charts/clawql-mcp/README.md`**, **`docs/deployment/helm.md`**, security docs — distinguish Obsidian memory mounts from **HashiCorp Vault**.
- **Vault-backed env injection:** Helm **`envFromSecrets`** merges multiple Secret refs into **`Deployment.envFrom`** for External Secrets / VSO → ClawQL env.
- **Bundled HashiCorp Vault + default guard:** Chart depends on **`hashicorp/vault`** (**`hashicorpvault`** subchart alias — RFC 1123-safe names); **`secretSourcing.requireVaultBackedSecrets=true`** requires **`envFromSecret`** or **`envFromSecrets`** unless overridden (desktop overlay disables both for labs).
- **External Secrets + Vault KV:** **`docs/deployment/external-secrets-operator-install.md`**, **`external-secrets-vault-cluster-secret-store.yaml`**, **`vault-external-secrets-kubernetes-auth.yaml`**, **`vault-kubernetes-auth-tokenreview-rbac.yaml`**, **`vault-policy-clawql-eso-read.hcl`**.
- **Istio `AuthorizationPolicy` for Vault:** **`vault-istio-authorizationpolicy.yaml`**, ambient waypoint variant, **`make verify-vault-policy`** + **`scripts/kubernetes/verify-vault-policy.sh`**.
- **Roadmap / IDP:** **`docs/roadmap/gap-closure-plan-prioritized-2026.md`**, **`docs/roadmap/idp-master-requirements-matrix.md`**, **`docs/adr/0004-argo-cd-workflows-clawql-pipelines.md`** (optional workflow MCP + Argo), **`docs/roadmap/argo-workflows-cd-provider.md`**, **`docs/openclaw/openclaw-idp-skill-profile.md`** — ties to epic **[#259](https://github.com/danielsmithdevelopment/ClawQL/issues/259)** (merge **[#260](https://github.com/danielsmithdevelopment/ClawQL/pull/260)**).
- **Docs site:** home + **Learn** refactors — **`HomeMarketingSections`**, **`LearnCardSections`**, **`docs-site-card-data`**, **`ReferenceResourceCard`**, slimmer **Resources** / **Navigation** (same merge).

### Changed

- **Local desktop north-south (Istio):** On **docker-desktop** / **rancher-desktop** / **docker-for-desktop** kube contexts, **`install-istio-docker-desktop.sh`** uses **`Service/clawql-mcp-ingress` `type: LoadBalancer`** (maps to **localhost**) and skips **`hostNetwork`**, because **`hostNetwork`** binds inside the Kubernetes VM and host browsers saw **connection refused** on **127.0.0.1:80**. **`CLAWQL_ISTIO_GATEWAY_HOST_NETWORK`** is **auto** when unset (**hostNetwork** on other contexts). Stale **`ingress-nginx`** is uninstalled when Istio owns routes (**`CLAWQL_LOCAL_K8S_REMOVE_STALE_INGRESS_NGINX_WITH_ISTIO`**, default **`1`**). VirtualServices under **`docker/istio/docker-desktop/`**; **`svc/clawql-mcp-http`** stays **ClusterIP** via Helm **`--set`** (no **`kubectl patch`** on **`spec.type`**). See **`docker/README.md`**.
- **Istio `clawql.localhost` + MCP:** **`clawql-docs-ui-localhost`** routes **`/mcp`**, **`/graphql`**, and **`/healthz`** to **`clawql-mcp-http:8080`** before the docs-site catch-all so **`http://clawql.localhost/mcp`** does not hit Next.js (**404** on Cursor SSE fallback).
- **Cursor MCP URL (Docker Desktop macOS):** **`.cursor/mcp.json.example`** defaults **`http://127.0.0.1/mcp`** when **`localhost` → `::1`** leaves nothing on **[::1]:80**; **`scripts/kubernetes/smoke-mcp-http-istio-gateway.sh`** + **`make smoke-mcp-http-istio-gateway`** verify Streamable **`POST /mcp`** through Envoy.
- **`values-docker-desktop.yaml`:** **`hashicorpVault.enabled: false`** and **`secretSourcing.requireVaultBackedSecrets: false`** for single-node **`make local-k8s-up`** ergonomics.
- **`make helm-lint`:** uses **`values-lint.yaml`** and **`--set envFromSecret=…`** so templates satisfy **`secretSourcing`** during CI validation.
- **`make local-k8s-up` install time:** default **`CLAWQL_LOCAL_K8S_FULL_STACK=1`** keeps the full **`values-docker-desktop.yaml`** stack; **`helm --wait`** defaults to **45m** (override **`CLAWQL_HELM_TIMEOUT`**). Opt-in quick path: **`CLAWQL_LOCAL_K8S_FULL_STACK=0`** passes Helm **`--set`** to turn off **Onyx, Flink, document pipeline, NATS, and provider Ingress** and shortens the default **`helm --wait`** to **8m**.
- **Local Kubernetes (`make local-k8s-up`) — prod parity:** **`values-docker-desktop.yaml`** enables **Ingress** for MCP at **`http://clawql-mcp.localhost/mcp`** (same **hostname + `/mcp`** pattern as production behind **Ingress / Gateway**; **TLS** only in prod). **`svc/clawql-mcp-http`** stays **LoadBalancer** for **gRPC** / diagnostics (**`kubectl get svc`** for **`EXTERNAL-IP`**). **`.cursor/mcp.json.example`** uses the Ingress URL. **`CLAWQL_ISTIO_MCP_HTTP_SERVICE_CLUSTERIP`** defaults to **0**; set **`=1`** for optional **Istio** gateway MCP on **`http://localhost/mcp`**. **Compose** still uses **`http://localhost:8080/mcp`**.
- **Helm `--wait` reliability (full stack unchanged):** Flink **TaskManager** no longer mounts read-only **`flink-conf.yaml`** (conflicts with Flink 1.19 entrypoint); TM/JM memory **process** sizes raised to satisfy Flink’s minimum fractions; Onyx API gets **`NUM_RETRIES_ON_STARTUP=120`** for slow Vespa/OpenSearch on cold single-node clusters (avoids **`Could not connect to a document index`** during **`setup_onyx`**).
- **Local Kubernetes — Istio + Rancher Desktop:** **`scripts/kubernetes/lib/select-local-k8s-context.sh`** and **`rancher-rdctl.sh`** (Lima / **istio-cni** lab fixes), wait for **Kyverno** before Istio Helm, **`install-istio-docker-desktop.sh`** / **`local-k8s-docker-desktop.sh`** hardening (**ambient** vs **sidecar**, optional gateway **NodePort**), **`values-docker-desktop.yaml`** tuning and MCP **Service**/**Deployment** mesh annotations; **Makefile** drops default MCP port-forward; small **`src/server-http.ts`** path for gateway probes ([#271](https://github.com/danielsmithdevelopment/ClawQL/pull/271)).
- **Streamable HTTP (optional):** set **`CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE=1`** to prefer JSON responses for **`StreamableHTTPServerTransport`** (helps some MCP clients / proxies); default unchanged.

## [6.0.0] - 2026-05-03

Major release: **Helm** broker paths migrate to **Dragonfly** only (**breaking** values + object names); **`sandbox_exec`** is **opt-in**; Docker Desktop **Istio** lab uses **Grafana Tempo** (optional **Loki**); **`audit`** exposes **Prometheus** metrics and optional **Loki** push; **Learn** docs on **docs.clawql.com**; optional **Label Studio HITL**; **`GET /metrics`**, **OTLP** traces, and Prometheus scrape wiring. Release notes: **[`RELEASE_NOTES_v6.0.0.md`](docs/release/RELEASE_NOTES_v6.0.0.md)**; upgrade guide for brokers: [**ADR 0003**](docs/adr/0003-tempo-dragonfly-local-operations.md). **`manifests/charts/clawql-mcp`** **Chart.version** **0.6.x** with **`appVersion` `6.0.0`**.

### Changed

- **Docker Desktop Istio observability:** removed the Istio sample **Jaeger** addon; **Grafana Tempo** is the sole trace backend when **`CLAWQL_ISTIO_INSTALL_HEAVY_OBSERVABILITY_ADDONS=1`**. **`CLAWQL_ISTIO_INSTALL_LOKI_TEMPO=0`** skips **Helm Loki** only (Tempo and the OTel collector remain). Deleted **`docker/istio/docker-desktop/otel-collector-jaeger-only.yaml`**.

### Breaking

- **Helm `clawql-mcp` — Dragonfly only, values rename:** **`stores.redis`** → **`stores.dragonfly`** and **`onyx.redis`** → **`onyx.dragonfly`**. Kubernetes names change (**`*-redis`** → **`*-dragonfly`** for shared store; **`onyx-cache`** → **`onyx-dragonfly`** for Onyx). Redis OSS is **not** an in-chart option (**AGPL/RSAL** posture + prefer **Dragonfly** **Apache 2.0** and throughput for broker workloads). **`redis://…`** env URLs remain (**RESP** / Celery naming). See [**ADR 0003**](docs/adr/0003-tempo-dragonfly-local-operations.md). Migrate custom **`values`** / **`--set`** accordingly; expect a one-time replacement of those Deployments/Services on **`helm upgrade`**.

- **`sandbox_exec`:** the MCP tool is registered only when **`CLAWQL_ENABLE_SANDBOX=1`** (same **default off — opt in** band as **`schedule`**, **`notify`**, **`ouroboros_*`** in the [feature tiers diagram](docs/readme/images/clawql-feature-tiers.png)). Previously **`sandbox_exec`** was always listed; restore visibility by setting the flag (still configure **`CLAWQL_SANDBOX_BACKEND`**, bridge URL + token, Docker, or Seatbelt as before) ([#207](https://github.com/danielsmithdevelopment/ClawQL/issues/207)).

### Documentation

- **OpenClaw + ClawQL:** **`docs/openclaw/using-openclaw-with-clawql.md`** (full guide — concepts, install, HTTP/stdio, **`openclaw mcp set`** JSON, env, validation, remote, IDP pointer, troubleshooting); website **`/openclaw`** (Navigation, sitemap); cross-links from **`docs/openclaw/clawql-bootstrap.md`**, **`docs/readme/deployment.md`**, **`docs/clawql-ecosystem.md`**, **`apps/docs/src/app/deployment/page.mdx`**, **`apps/docs/src/app/mcp-clients/page.mdx`** ([#226](https://github.com/danielsmithdevelopment/ClawQL/issues/226)).
- **OpenClaw bootstrap:** **`docs/openclaw/clawql-bootstrap.md`** — **Hands-on sequence** (smoke → **`npm run start:http`** → OpenClaw URL **`/mcp`** → first prompt; stdio alternative); **`npm install -g openclaw`** + **`openclaw mcp set`** JSON for HTTP **`url`** vs stdio **`command`/`args`** (OpenClaw **2026.x** CLI); clarify **`openclaw-mcp`** npm vs **`clawql-mcp`** ([#226](https://github.com/danielsmithdevelopment/ClawQL/issues/226)).
- **Grafana follow-up ([#225](https://github.com/danielsmithdevelopment/ClawQL/issues/225)):** **`docs/grafana/README.md`** — post-[#210](https://github.com/danielsmithdevelopment/ClawQL/issues/210) tracking, OpenClaw/Agent deliverable table, GitOps note; **`docs/openclaw/clawql-bootstrap.md`** — observability section + manual checklist row + Related issues link.
- **Grafana — ClawQL Core Observability:** **`docs/grafana/clawql-core-observability.json`** (importable dashboard for native-protocol **`/metrics`**), **`docs/grafana/README.md`** (Prometheus scrape requirement, Istio dashboard IDs, OpenClaw handoff → [#128](https://github.com/danielsmithdevelopment/ClawQL/issues/128)), **`docs/deployment/docker-desktop-istio-observability.md`** (Grafana step 6 — import) ([#210](https://github.com/danielsmithdevelopment/ClawQL/issues/210)).
- **Tailscale / Headscale (beginners):** **`docs/deployment/tailscale-and-headscale-for-clawql.md`** (managed Tailscale vs Headscale, concepts, MagicDNS, **`CLAWQL_MCP_URL`**, Kubernetes vs tailnet DNS, troubleshooting; **regulatory context** — HIPAA / SOC 2 / GDPR / CCPA **control themes**, not legal advice), website route **`/tailscale`** (**`apps/docs/src/app/tailscale/page.mdx`**), **Navigation**, **Resources**, and **sitemap** wiring; cross-links from **`headscale-tailnet.md`**, **`deployment/page.mdx`**, **`docs/README.md`**, **`docs/readme/deployment.md`**, **`docs/clawql-ecosystem.md`**, **`README.md`**, **`.env.example`**, **`docs/readme/getting-started.md`** ([#206](https://github.com/danielsmithdevelopment/ClawQL/issues/206), [#211](https://github.com/danielsmithdevelopment/ClawQL/issues/211), [#213](https://github.com/danielsmithdevelopment/ClawQL/issues/213)).
- **Headscale tailnet runbook:** **`docs/deployment/headscale-tailnet.md`** (topology, firewall, MagicDNS **`*.clawql.local`**, enrollment outline, **`CLAWQL_MCP_URL`** / **`BASE_URL`** alignment, validation checklist, public MCP URL deprecation after cutover), least-privilege starter ACL **`docs/deployment/headscale-acls-clawql.hujson`**, index link in **`docs/README.md`**, cross-links from **`docs/readme/deployment.md`**, **`docs/clawql-ecosystem.md`** (service map vs tailnet DNS), **`.env.example`**, **`README.md`** (deployments map), **`apps/docs/src/app/deployment/page.mdx`** ([#206](https://github.com/danielsmithdevelopment/ClawQL/issues/206), [#213](https://github.com/danielsmithdevelopment/ClawQL/issues/213)).
- **Tailnet MCP URLs + env hygiene:** **`docs/readme/deployment.md`** (private Tailscale MagicDNS **`url`**, **`CLAWQL_MCP_URL`** for workflows only, aligning **`*_BASE_URL`** with tailnet hosts), **`docs/readme/configuration.md`** (dotenv load order, **`CLAWQL_*`** vs legacy aliases), **`.env.example`** cross-links ([#195](https://github.com/danielsmithdevelopment/ClawQL/issues/195), [#211](https://github.com/danielsmithdevelopment/ClawQL/issues/211)).
- **Observability:** **`docs/readme/deployment.md`**, **`docs/mcp/mcp-tools.md`** (See also), **`docs/mcp/enterprise-mcp-tools.md`** (regulated deployments), **`.env.example`**, **`docs/adr/0002-multi-protocol-supergraph.md`** (#191 row), **`apps/docs/src/app/deployment/page.mdx`** — **`GET /metrics`** (**`prom-client`**) plus optional **`GET /healthz`** **`nativeProtocolMetrics`** ([#191](https://github.com/danielsmithdevelopment/ClawQL/issues/191)).
- **ClawQL Learn (docs site):** **`/learn`** how-to guides (including **OpenClaw with ClawQL** at **`/learn/openclaw-and-clawql`**), per-page TOC, sitemap, Navigation, WebMCP path hints ([#238](https://github.com/danielsmithdevelopment/ClawQL/issues/238)).

### Added

- **Docker Desktop Istio lab — Loki + Tempo:** **`scripts/kubernetes/install-istio-docker-desktop.sh`** installs **Grafana Tempo** (Helm **`clawql-tempo`**) whenever heavy observability addons are on, and **Grafana Loki** when **`CLAWQL_ISTIO_INSTALL_LOKI_TEMPO`** is not **`0`**. **`docker/istio/docker-desktop/otel-collector.yaml`** forwards OTLP traces to **Tempo** only (no Istio sample **Jaeger**). Values: **`docker/istio/docker-desktop/loki-values-docker-desktop.yaml`**, **`tempo-values-docker-desktop.yaml`**. Docs: **`docs/deployment/docker-desktop-istio-observability.md`**, **`docker/README.md`**, **`docs/grafana/README.md`**, website **`/docker-desktop-observability`**.

- **`audit` observability:** Prometheus aggregates **`clawql_audit_append_total`**, **`clawql_audit_ring_entries_dropped_total`**, **`clawql_audit_clear_total`**, **`clawql_audit_buffer_entries`** on **`GET /metrics`**; optional **`CLAWQL_LOKI_PUSH_URL`** (+ bearer / tenant / job / timeout) fires a non-blocking Loki **`/loki/api/v1/push`** per **`audit.append`**. Docs: **`docs/mcp/mcp-tools.md`**, **`docs/mcp/enterprise-mcp-tools.md`**, **`docs/readme/configuration.md`**, **`.env.example`**, website **`/learn/audit-tool-and-observability`**.

- **Bundled OpenAPI providers — pregenerated GraphQL:** committed **`introspection.json`** and **`schema.graphql`** where **`npm run pregenerate-graphql`** succeeds for **`tika`**, **`gotenberg`**, **`paperless`**, **`stirling`**, **`jira`**, **`github`**, **`n8n`**, and **`sentry`** ([#125](https://github.com/danielsmithdevelopment/ClawQL/issues/125)).

- **Ouroboros default executor — optional Onyx ingest after Paperless:** With **`CLAWQL_OUROBOROS_ONYX_AFTER_PAPERLESS`** and seed **`metadata.onyx_ingest_after_paperless`**, append **`execute`** on **`onyx::onyx_ingest_document`** after a successful Paperless step whose JSON **`result`** includes a document **`id`**; optional **`CLAWQL_ONYX_CC_PAIR_ID`** ([#120](https://github.com/danielsmithdevelopment/ClawQL/issues/120)).

- **HITL / Label Studio (optional):** MCP **`hitl_enqueue_label_studio`** (**`CLAWQL_ENABLE_HITL_LABEL_STUDIO=1`**) posts tasks to Label Studio **`/api/projects/{id}/import`**; Streamable HTTP **`POST /hitl/label-studio/webhook`** ingests reviewer payloads into **`memory_ingest`** (or **`audit`** when the vault is unavailable). Env: **`CLAWQL_LABEL_STUDIO_URL`**, **`CLAWQL_LABEL_STUDIO_API_TOKEN`**, **`CLAWQL_HITL_WEBHOOK_TOKEN`** (required for webhook when **`NODE_ENV=production`**). Docs: **`docs/mcp/hitl-label-studio.md`**, **`docs/mcp/mcp-tools.md`**, **`docs/openclaw/clawql-bootstrap.md`**; Helm **`enableHitlLabelStudio`** ([#228](https://github.com/danielsmithdevelopment/ClawQL/issues/228)).

- **Helm / Kustomize — Prometheus scrape `clawql-mcp-http` `/metrics`:** **`metrics.prometheusScrapeAnnotations`** on **`manifests/charts/clawql-mcp`** (default **enabled** — **`prometheus.io/*`** on the MCP **Service** for Istio sample Prometheus **`kubernetes-service-endpoints`**); optional **`metrics.serviceMonitor`** (**`monitoring.coreos.com/v1`**) for Prometheus Operator; **`service.annotations`** merge; **`manifests/kustomize/base/service-mcp-http.yaml`** annotations for parity. Docs: **`manifests/charts/clawql-mcp/README.md`**, **`docs/deployment/helm.md`**, **`docs/grafana/README.md`** ([#210](https://github.com/danielsmithdevelopment/ClawQL/issues/210)).

- **Docker Desktop Istio follow-ups:** **`local-k8s-docker-desktop.sh`** patches **`svc/clawql-mcp-http`** to **`ClusterIP`** when the Istio ingress gateway is installed (**`CLAWQL_ISTIO_MCP_HTTP_SERVICE_CLUSTERIP`**, default **`1`**); **`scripts/kubernetes/smoke-grpcurl-istio-gateway-mcp.sh`** + **`make smoke-grpcurl-istio-gateway-mcp`** for **`grpcurl`** **`grpc.health.v1.Health/Check`** on **`localhost:50051`** ([#155](https://github.com/danielsmithdevelopment/ClawQL/issues/155)).

- **Prometheus (`GET /metrics`, core):** **`prom-client`** OpenMetrics exposition for native GraphQL/gRPC merge gauges and execute counters per **`sourceLabel`**; same signals as optional JSON on **`GET /healthz`**. Disable the HTTP route with **`CLAWQL_DISABLE_HTTP_METRICS=1`** only when necessary ([#191](https://github.com/danielsmithdevelopment/ClawQL/issues/191)).

- **Optional OTLP traces (Tempo / OTLP backends):** **`CLAWQL_ENABLE_OTEL_TRACING=1`** with **`OTEL_EXPORTER_OTLP_ENDPOINT`** or **`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`** registers OTLP HTTP export and **`mcp.tool.<name>`** spans for MCP handlers (including **`ouroboros_*`**); OpenTelemetry packages load only when the flag is set ([#160](https://github.com/danielsmithdevelopment/ClawQL/issues/160)).

- **Native protocol metrics per source:** when **`CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS=1`**, **`GET /healthz`** **`nativeProtocolMetrics`** includes **`graphqlBySource`** and **`grpcBySource`** (merge gauges and cumulative execute counters per GraphQL/gRPC **`sourceLabel`**), alongside existing aggregate fields ([#191](https://github.com/danielsmithdevelopment/ClawQL/issues/191)).

- **`sandbox_exec`:** **`CLAWQL_ENABLE_SANDBOX=1`** registers the tool; **`CLAWQL_SANDBOX_BACKEND=auto`** enables **Seatbelt** → **Docker** → **bridge**; **unset** **`CLAWQL_SANDBOX_BACKEND`** = bridge path when executing. Responses include **`backend`** ([#207](https://github.com/danielsmithdevelopment/ClawQL/issues/207)).

## [5.0.0] - 2026-04-27

Major release: **ADR 0002** native **GraphQL** + **gRPC** on the merged **`search` / `execute`** surface; **Core** MCP tools (**`audit`**, **`cache`**) always registered; golden-image **CI** + **Kyverno** defaults (**Helm 0.5.x**); supply-chain and security docs. Bugfixes: [#167](https://github.com/danielsmithdevelopment/ClawQL/issues/167), [#168](https://github.com/danielsmithdevelopment/ClawQL/issues/168).

### Fixed

- **Cloudflare `execute` auth:** **`mergedAuthHeaders("cloudflare")`** supports **Global API Key** pairs (**`X-Auth-Email`** + **`X-Auth-Key`**) via **`CLOUDFLARE_EMAIL`** / **`CLAWQL_CLOUDFLARE_EMAIL`** and **`CLOUDFLARE_API_KEY`** / **`CLAWQL_CLOUDFLARE_GLOBAL_API_KEY`** / **`CLOUDFLARE_GLOBAL_API_KEY`**; explicit **`CLOUDFLARE_API_TOKEN`** / **`CLAWQL_CLOUDFLARE_API_TOKEN`** still take precedence over **`CLAWQL_BEARER_TOKEN`** ([#168](https://github.com/danielsmithdevelopment/ClawQL/issues/168)).
- **Ouroboros default engines evaluator:** provider evidence for acceptance criteria no longer uses a whole-payload substring match (so text like **`goal`** cannot “cover” Cloudflare); inference uses **`operationId`**, merged **`label::`** prefixes, and path-style heuristics ([#167](https://github.com/danielsmithdevelopment/ClawQL/issues/167)).

### Breaking

- **`audit` MCP tool:** **`CLAWQL_ENABLE_AUDIT`** and Helm **`enableAudit`** removed — **`audit`** is always registered ([#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)). Delete obsolete env / chart keys; **`listTools`** always includes **`audit`**.
- **`cache` MCP tool:** **`CLAWQL_ENABLE_CACHE`** and Helm **`enableCache`** removed — **`cache`** is always registered ([#75](https://github.com/danielsmithdevelopment/ClawQL/issues/75)). Delete obsolete env / chart keys; **`listTools`** always includes **`cache`**.
- **`manifests/charts/clawql-mcp`:** value keys **`enableAudit`** and **`enableCache`** removed (Core tools are not configurable via Helm); **`appVersion`** **`5.0.0`** with **`clawql-mcp`** major (Helm **`Chart.version`** **0.5.x**—see **`manifests/charts/clawql-mcp/Chart.yaml`**).
- **`clawql-ouroboros` / MCP `ouroboros_*` tools:**
  - **`maxGenerations`** no longer produces a converged-success outcome when convergence gates are unsatisfied — runs end **exhausted** (`converged: false`) instead of a false-positive converged state.
  - **Convergence gates:** evaluation / approval checks block **all** convergence exits (similarity, stagnation, oscillation); **`final_approved: false`** prevents convergence.
  - **Executor routing:** route hints from **`brownfield_context.context_references`** execute as a **sequence** (multi-route), not only the first match.
  - **Evaluator:** provider-aware acceptance criteria are evaluated **per criterion**, with improved provider inference (for example, **`repos/list-commits`** maps to GitHub).

- **`manifests/charts/clawql-mcp` (0.5.3):** **`kyverno.imageSignaturePolicy.enabled`** defaults to **`true`** — the chart renders a **`ClusterPolicy`** unless disabled. Install **[Kyverno](https://kyverno.io/)** before **`helm upgrade`**, or pass **`--set kyverno.imageSignaturePolicy.enabled=false`** on clusters that do not use Kyverno yet.

- **`make local-k8s-up` / `scripts/kubernetes/local-k8s-docker-desktop.sh`:** installs **Kyverno** and **enforces Cosign** for **`ghcr.io/danielsmithdevelopment/clawql-mcp*`** and **`clawql-website*`** in the **`clawql`** release namespace (**`values-docker-desktop.yaml`**). **`CLAWQL_LOCAL_K8S_BUILD_IMAGE=1`** and **`CLAWQL_LOCAL_K8S_BUILD_UI_IMAGE=1`** are **rejected**. **Helm 3** is **required** for every install path (including **`CLAWQL_LOCAL_K8S_INSTALLER=kustomize`**). Default UI image is **GHCR** (not a local **`docker build`**).

### Changed

- **Docs:** **Feature tiers** aligned with the architecture diagram — **ClawQL Core** (`search`, `execute`, `audit`, `cache`, no opt-out), **default on — opt out** (vault memory, Documents stack), **default off — opt in** (schedule, notify, Onyx wrapper, Ouroboros; Sandbox bridge–gated `sandbox_exec`) — in **`docs/readme/configuration.md`**, plus cross-links from **`README.md`**, **`docs/mcp/mcp-tools.md`**, **`docs/README.md`**, **`.env.example`**, **`docs/mcp/onyx-knowledge-tool.md`**, and the website **Concepts** / **Tools** pages.
- **`memory_ingest` / `memory_recall`:** register by default; set **`CLAWQL_ENABLE_MEMORY=0`** to opt out. **Helm:** **`enableMemory: true`** (default); when **`false`**, the chart injects **`CLAWQL_ENABLE_MEMORY=0`**. Docs: **[`docs/mcp/mcp-tools.md`](docs/mcp/mcp-tools.md)**, **[`docs/mcp/cache-tool.md`](docs/mcp/cache-tool.md)**, **[`README.md`](README.md)**, **`.env.example`**, **[`manifests/charts/clawql-mcp/README.md`](manifests/charts/clawql-mcp/README.md)**.
- **Document stack opt-out:** **`CLAWQL_ENABLE_DOCUMENTS=0`** (default on when unset) omits bundled **tika**, **gotenberg**, **paperless**, **stirling**, and **onyx** from the default **`all-providers`** merge; unregisters **`ingest_external_knowledge`**; **`knowledge_search_onyx`** requires both **`CLAWQL_ENABLE_ONYX=1`** and documents enabled. **`CLAWQL_BUNDLED_PROVIDERS=…`** can still list document vendors explicitly. **Helm:** **`enableDocuments: true`** by default; set **`false`** to inject **`CLAWQL_ENABLE_DOCUMENTS=0`**. See **[`docs/mcp/mcp-tools.md`](docs/mcp/mcp-tools.md)**, **[`src/provider-registry.ts`](src/provider-registry.ts)** (`BUNDLED_DOCUMENT_VENDOR_IDS`).
- **`manifests/charts/clawql-mcp`:** **`docs/deployment/helm.md`** and **`manifests/charts/clawql-mcp/README.md`** aligned with Core tools and optional flags.
- **MCP `Implementation.version`:** reads **`clawql-mcp`** **`package.json`** at runtime (**`src/npm-version.ts`**) for stdio / HTTP / gRPC transports.

### Documentation

- **Golden image pipeline (E2E + enforcement):** new **[`docs/security/golden-image-pipeline.md`](docs/security/golden-image-pipeline.md)** — **`repo-supply-chain`** → single **OCI** build (**MCP** + **website**) → **Trivy** → **`skopeo copy`** → **Cosign** → **`imagetools`** promotion; **Kyverno + Helm** default admission; limits table. Linked from **`docs/security/README.md`**, **`docs/README.md`**, **`README.md`**, **`docs/readme/deployment.md`**, **`docker/README.md`**, **`docs/deployment/helm.md`**, **`docs/security/image-signature-enforcement.md`**, and the website **Security**, **Deployment**, and **Helm** pages.

- **Image signature enforcement at deploy:** **[`docs/security/image-signature-enforcement.md`](docs/security/image-signature-enforcement.md)** explains why **Cosign in CI** is not enough by itself, and documents **Kyverno `verifyImages`** (keyless / GitHub Actions issuer + subject regex) plus digest-first Helm guidance. **Helm:** **`ClusterPolicy`** is **on by default** (chart **0.5.3**); **`make local-k8s-up`** installs **Kyverno** on Docker Desktop (**#132** / matrix row **19**).

- **Defense in depth — deliverables matrix:** **[`docs/security/clawql-security-defense-deliverables.md`](docs/security/clawql-security-defense-deliverables.md)** maps **`clawql-security-defense-in-depth.md`** controls to **shipped / partial / planned / customer** status, **GitHub issues**, and **Helm / CI / docs** artifacts ([#164](https://github.com/danielsmithdevelopment/ClawQL/issues/164)). Linked from the reference guide header/footer, **`docs/README.md`**, slides **79–80** (resource table + explicit “shipped vs roadmap” pointer). Slide **vision** (Golden Image, **SBOM**, **Cosign**, full stack) is **unchanged**; the matrix **adds** an auditable backlog beside the narrative.

### Added

- **ADR 0002 — Multi-protocol supergraph:** **[`docs/adr/0002-multi-protocol-supergraph.md`](docs/adr/0002-multi-protocol-supergraph.md)** — **clawql-mcp 5.0.0** targets first-class **GraphQL** + **gRPC** only; Postgres / Redis / SQLite / NATS / Fabric / The Graph / x402 remain backlog under epic **[#178](https://github.com/danielsmithdevelopment/ClawQL/issues/178)** (label **`supergraph`**).
- **`src/spec-kind.ts`:** **`SpecKind`** union and **`normalizeOperationId`** / **`sanitizeOperationSegment`** (`kind__provider__operation`) — foundation for [#181](https://github.com/danielsmithdevelopment/ClawQL/issues/181).
- **Native GraphQL + gRPC:** **`CLAWQL_GRAPHQL_SOURCES`** (JSON array: HTTP introspection → merged operations; **`execute`** POSTs to each endpoint), **`CLAWQL_GRAPHQL_URL`** / **`CLAWQL_GRAPHQL_NAME`** / **`CLAWQL_GRAPHQL_HEADERS`** (single-endpoint shortcut for GraphQL-only APIs such as Linear—no OpenAPI spec env), and **`CLAWQL_GRPC_SOURCES`** (JSON array: **`@grpc/proto-loader`** + unary **`@grpc/grpc-js`** clients). **`shouldLoadNativeProtocolsOnlyMode()`** skips bundled REST defaults when only native sources are configured. **`Operation.protocolKind`** / **`nativeGraphQL`** / **`nativeGrpc`**; merged in **`loadSpec`** alongside OpenAPI/Discovery (or stub shell); **`execute`** dispatches before REST / OpenAPI→GraphQL.
- **GraphQL index without live introspection:** per-source **`schemaPath`** / **`introspectionPath`**, or **`CLAWQL_GRAPHQL_SCHEMA_PATH`** / **`CLAWQL_GRAPHQL_INTROSPECTION_PATH`** with **`CLAWQL_GRAPHQL_URL`**, load SDL or saved introspection JSON when HTTP introspection is blocked; **`endpoint`** remains the **`execute`** POST target.
- **Bundled GraphQL-only provider Linear:** **`linear`** in **`BUNDLED_PROVIDERS`** — vendored SDL from Linear’s MIT-licensed SDK (**`providers/linear/schema.graphql`**), **`CLAWQL_PROVIDER=linear`** or **`CLAWQL_BUNDLED_PROVIDERS=…,linear`** / **`all-providers`**; auth **`LINEAR_API_KEY`** / **`CLAWQL_LINEAR_API_KEY`**; refresh SDL via **`npm run fetch-linear-schema`**.
- **`registerSpecCacheShutdownHooks`** — **`SIGINT`** / **`SIGTERM`** invoke **`resetSpecCache`** (closes native gRPC channels).
- **`CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS=1`** — optional **`nativeProtocolMetrics`** object on **`GET /healthz`** (merge counts + execute ok/err counters).
- **Release-hardening test coverage for `clawql-ouroboros`:**
  - new suites for `InMemoryEventStore`, `mcp-hooks`, and `startSeedsPoller`,
  - expanded `ConvergenceCriteria` coverage for approval, stagnation-gate, and oscillation-gate scenarios,
  - expanded default-engine coverage for mixed-route execution and provider-evidence edge cases.

- **`manifests/charts/clawql-mcp` (0.5.2–0.5.3):** Kyverno **`ClusterPolicy`** (**`templates/kyverno-clusterpolicy-cosign.yaml`**); **`enabled`** default **true** as of **0.5.3**; **`matchReleaseNamespaceOnly`** for Docker Desktop (**`values-docker-desktop.yaml`**). **`scripts/kubernetes/local-k8s-docker-desktop.sh`** installs **Kyverno** (Helm chart pin **`CLAWQL_KYVERNO_CHART_VERSION`**, default **3.7.2**), rejects unsigned local image env vars, pulls signed **`ghcr.io/.../clawql-website`**, and applies the policy on the Kustomize path via **`helm template --show-only`**. **`make helm-lint`** templates with policy on and off.

- **Golden image / supply chain (GitHub Actions):** [`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml) runs **`repo-supply-chain`** (**OSV-Scanner**, **Trivy** fs, **Syft** CycloneDX artifact — aligned with CI **`supply-chain`**), then **one BuildKit** OCI layout export (`tar=false`) + **Trivy** (**HIGH** / **CRITICAL**, pinned **`ghcr.io/aquasecurity/trivy:0.59.1`**) **before any GHCR write**; **`skopeo copy`** pushes **that same OCI layout** (no second build), then **Cosign** and **`docker buildx imagetools create`** for **`latest`** / **`nightly`** / **`nightly-YYYYMMDD`** (**`id-token: write`** for OIDC). **npm** publish guidance: **[`docs/security/npm-supply-chain.md`](docs/security/npm-supply-chain.md)** ([#156](https://github.com/danielsmithdevelopment/ClawQL/issues/156)). [`.github/workflows/ci.yml`](.github/workflows/ci.yml) **`supply-chain`** uploads a **Syft** **CycloneDX JSON** artifact (**`sbom-cyclonedx-repository`**, image **`anchore/syft:v1.19.0`**). Operator notes: **`docker/README.md`** (verify / artifacts); matrix rows **5**, **8–10** in **[`docs/security/clawql-security-defense-deliverables.md`](docs/security/clawql-security-defense-deliverables.md)**.
- **CI:** **`supply-chain`** job runs **[OSV-Scanner](https://google.github.io/osv-scanner/)** (`ghcr.io/google/osv-scanner`, **`osv-scanner.toml`**) on the repo (recursive lockfile / manifest scan) and **[Trivy](https://github.com/aquasecurity/trivy)** filesystem **`vuln`** scan (**HIGH** / **CRITICAL**, **`.trivyignore`**); both gate **`test`** (and optional Ouroboros Postgres) on green.
- **Supply-chain hygiene:** npm **`overrides`** for transitive **`hono`** / **`vite`** / **`postcss`** / **`path-to-regexp`** (from MCP SDK + Vitest), **`clawql-ouroboros`** **`uuid@14`**, website **`postcss`** / **`fast-xml-parser`** overrides; **`bun.lock`** pinned **`yaml@1.10.3`** for swagger/oas stacks. **`GHSA-q4gf-8mx6-v5v3`** (Next.js ≥16.2.3) is documented in **`osv-scanner.toml`** / **`.trivyignore`** — docs site stays on **Next 16.1.7** + **`@opennextjs/cloudflare@1.18.x`** until MDX **`metadata`** exports work with Next **16.2+**.

## [4.1.0] - 2026-04-24

### Added

- **Docs:** **[`docs/design/graphql-mesh-node-compatibility.md`](docs/design/graphql-mesh-node-compatibility.md)** — Node **25** regression in **`@omnigraph/json-schema`** (`getUnionTypeComposers`: `Cannot set property input … only a getter`) when building GraphQL from the **full** bundled **`providers/slack/openapi.json`** (minimal Slack fixture in tests avoids it). Upstream: **[ardatan/graphql-mesh#9447](https://github.com/ardatan/graphql-mesh/issues/9447)**.
- **Onyx bundled provider + optional `knowledge_search_onyx`** ([#118](https://github.com/danielsmithdevelopment/ClawQL/issues/118)): `providers/onyx/openapi.yaml` (`onyx_send_search_message` → Onyx `POST /search/send-search-message`), merged as **`onyx`** in **`all-providers`**. Base URL **`ONYX_BASE_URL`**, auth **`ONYX_API_TOKEN`** / **`CLAWQL_ONYX_API_TOKEN`** (Bearer). When **`CLAWQL_ENABLE_ONYX=true`**, registers MCP tool **`knowledge_search_onyx`** (wrapper over **`execute`**). See **`providers/README.md`**, **`.env.example`**, guide **[`docs/mcp/onyx-knowledge-tool.md`](docs/mcp/onyx-knowledge-tool.md)**, and **[`docs/mcp/mcp-tools.md`](docs/mcp/mcp-tools.md)** (§ **`knowledge_search_onyx`**).
- **`clawql-ouroboros`** workspace package (`packages/clawql-ouroboros`): TypeScript **Seed** (Zod), **Wonder / Reflect**, **EvolutionaryLoop**, **ConvergenceCriteria**, **InMemoryEventStore**, **`ouroborosMcpTools`** (`mcp-hooks` entry), **`startSeedsPoller`** (`poller` entry). Documented in **[`docs/ouroboros/clawql-ouroboros.md`](docs/ouroboros/clawql-ouroboros.md)** with examples. Docs site: **`/ouroboros`**. **npm:** expanded **[`packages/clawql-ouroboros/README.md`](packages/clawql-ouroboros/README.md)** (standalone use, install paths, export table, limitations), **`LICENSE`** (Apache-2.0) in package **`files`**, **`homepage`** → **`https://docs.clawql.com/ouroboros`**, richer **`keywords`** / **`description`**. **Published** **`clawql-ouroboros@0.1.0`** to **`https://www.npmjs.com/package/clawql-ouroboros`**.
- **Optional Ouroboros MCP tools on `clawql-mcp`** ([#141](https://github.com/danielsmithdevelopment/ClawQL/issues/141), [#142](https://github.com/danielsmithdevelopment/ClawQL/issues/142)): **`CLAWQL_ENABLE_OUROBOROS=1`** registers **`ouroboros_create_seed_from_document`**, **`ouroboros_run_evolutionary_loop`**, **`ouroboros_get_lineage_status`** (from **`clawql-ouroboros/mcp-hooks`**). Workspace dependency **`clawql-ouroboros`**. Optional **`CLAWQL_OUROBOROS_DATABASE_URL`** → Postgres table **`clawql_ouroboros_events`**; otherwise in-memory **`EventStore`**. Documented in **[`docs/mcp/mcp-tools.md`](docs/mcp/mcp-tools.md)** and **`.env.example`**. Optional integration coverage: **`src/ouroboros/postgres-event-store.integration.test.ts`** (runs when **`CLAWQL_OUROBOROS_DATABASE_URL`** is set; otherwise **`describe.skipIf`**).
- **Optional MCP `notify` tool** ([#77](https://github.com/danielsmithdevelopment/ClawQL/issues/77)): when **`CLAWQL_ENABLE_NOTIFY=1`**, registers **`notify`** — a typed wrapper around Slack **`chat.postMessage`** (same stack as **`execute`** on **`chat_postMessage`**). Requires the Slack OpenAPI in the loaded spec and a bot token (**`CLAWQL_SLACK_TOKEN`**, …). Surfaces Slack **`ok: false`** JSON as a tool error. Documented in **[`docs/mcp/notify-tool.md`](docs/mcp/notify-tool.md)** (guide + examples), **[`docs/mcp/mcp-tools.md`](docs/mcp/mcp-tools.md)**, docs site page **`/notify`** (`apps/docs/src/app/notify/page.mdx`), and **[`README.md`](README.md)**. Remaining **`alert()`** scope: **[#150](https://github.com/danielsmithdevelopment/ClawQL/issues/150)**.
- **`memory_ingest` `toolOutputsFile`:** optional server-side read of a UTF-8 file path (allowlisted via **`CLAWQL_MEMORY_INGEST_FILE_ROOTS`**, default process **`cwd`**; **`CLAWQL_MEMORY_INGEST_FILE_MAX_BYTES`**, **`CLAWQL_MEMORY_INGEST_FILE=0`** to disable) so very large log or slide-deck text does not need to be embedded in MCP tool JSON. Documented in **[`docs/mcp/mcp-tools.md`](docs/mcp/mcp-tools.md)**, **[`docs/memory/memory-obsidian.md`](docs/memory/memory-obsidian.md)**, **[`docs/integrations/cursor-vault-memory.md`](docs/integrations/cursor-vault-memory.md)**, the **clawql-vault-memory** skill, and the **Tools** page on the docs site.
- **Test-only Onyx REST stub:** **`CLAWQL_TEST_ONYX_FETCH_STUB`**, optional **`CLAWQL_TEST_ONYX_FETCH_BODY`**, **`CLAWQL_TEST_ONYX_FETCH_HTTP_OK`** in **`src/rest-operation.ts`**; stdio **`callTool("knowledge_search_onyx")`** coverage in **`src/server.test.ts`** ([#144](https://github.com/danielsmithdevelopment/ClawQL/issues/144)). **Streamable HTTP** and **gRPC** **`listTools`** include **`knowledge_search_onyx`** when **`CLAWQL_ENABLE_ONYX=1`**: **`src/server-http.test.ts`**, **`src/grpc-onyx-parity.test.ts`**.
- **`memory_ingest` + Onyx citations ([#130](https://github.com/danielsmithdevelopment/ClawQL/issues/130)):** optional **`enterpriseCitations`** array (capped) stored as a vault Markdown block; helpers in **`src/enterprise-citations.ts`** (`extractEnterpriseCitationsFromOnyxSearchJson`, **`enterpriseCitationsFromOnyxSearchToolText`**). Docs: **`docs/mcp/mcp-tools.md`**, **`docs/mcp/onyx-knowledge-tool.md`**, **`docs/memory/memory-obsidian.md`**.
- **Onyx ingestion API in bundle ([#120](https://github.com/danielsmithdevelopment/ClawQL/issues/120)):** **`POST /onyx-api/ingestion`** as **`onyx_ingest_document`** in **`providers/onyx/openapi.yaml`** for post-Paperless **`execute`** workflows; guide §5 in **`docs/mcp/onyx-knowledge-tool.md`**.

### Changed

- **`vitest.config.ts`:** resolve **`graphql`** to **`index.js`** (not **`index.mjs`**) under Vitest so **`graphql-compose`** and **`@omnigraph/json-schema`** share one **`GraphQLDirective`** class — fixes **`server-http`** and other tests that build in-process GraphQL ([#138](https://github.com/danielsmithdevelopment/ClawQL/issues/138)).
- **`src/notify-graphql-path.test.ts`:** use **`src/test-utils/fixtures/minimal-slack-chat-postmessage.json`** so the GraphQL path stays green on **Node 25** (full **`providers/slack/openapi.json`** still triggers **`@omnigraph/json-schema`** — see **[`docs/design/graphql-mesh-node-compatibility.md`](docs/design/graphql-mesh-node-compatibility.md)**). Full-Slack GraphQL tests tracked in **[#151](https://github.com/danielsmithdevelopment/ClawQL/issues/151)**.
- **`npm run fetch-provider-specs`:** optional **`ONYX_BASE_URL`** (and **`ONYX_API_TOKEN`** / **`CLAWQL_ONYX_API_TOKEN`** for authenticated **`/openapi.json`**) refreshes **`providers/onyx/openapi.yaml`** ([#143](https://github.com/danielsmithdevelopment/ClawQL/issues/143)); upstream output can be large — trim before committing if CI regresses.
- **`manifests/charts/clawql-mcp`:** **`enableOnyx`** / **`onyxBaseUrl`** ([#118](https://github.com/danielsmithdevelopment/ClawQL/issues/118)); **`enableOuroboros`** / **`ouroborosDatabaseUrl`** ([#141](https://github.com/danielsmithdevelopment/ClawQL/issues/141), [#142](https://github.com/danielsmithdevelopment/ClawQL/issues/142)). Chart **0.4.0** (**`appVersion` 4.1.0**). **`docs/deployment/helm.md`** and **`manifests/charts/clawql-mcp/README.md`** updated.
- **`notify` / Slack `chat_postMessage` default `execute` fields** ([#77](https://github.com/danielsmithdevelopment/ClawQL/issues/77)): default projection now includes **`error`** and **`warning`** so Slack **`ok:false`** bodies are not dropped before **`notify`** surfaces **`error` + `slack`**. Expanded **`src/clawql-notify.test.ts`** (mocked **`node-fetch`** on multi-spec REST, **`thread_ts`** form body, empty **`channel`/`text`**). Future test work: **[`docs/backlog/archive/notify-tool-test-backlog.md`](docs/backlog/archive/notify-tool-test-backlog.md)**.

- **Node / CI:** `engines` **>=22**; workflows use **25** in `actions/setup-node` and test on **22 / 24 / 25** (Node 20 removed). **Docker** build: **`node:25-`** (`bookworm-slim` / `alpine`); **Distroless** image **`gcr.io/distroless/nodejs24-debian13`**. Bumped **docker/build-push-action**, **docker/metadata-action**, **docker/login-action**, and **docker/setup-buildx-action** to current majors so those steps no longer run on deprecated Node 20. (Node **26** is not published on `nodejs.org` dist or in distroless yet; adopt when available.)

## [4.0.0] - 2026-04-21

### Added

- **`CLAWQL_BUNDLED_PROVIDERS`:** merge only the requested bundled vendor ids and/or **`google`** (expands to the on-disk Google Cloud manifest). The explicit alternative to **`all-providers`**; no other “partial” default.
- **`execute`** on **`multipart/form-data`** operations: **`Buffer`/`Uint8Array`/`Blob`/`File`**, optional **`{field}FileName`** for filenames ([#124](https://github.com/danielsmithdevelopment/ClawQL/issues/124)).
- **`CLAWQL_PROVIDER_AUTH_JSON`:** single JSON env mapping merged **`specLabel`** → credentials (string Bearer/Token or header object), with **`google`** as catch-all for Google Cloud Discovery slugs. When set, **`Authorization`** in **`CLAWQL_HTTP_HEADERS`** is ignored so each provider can authenticate independently; other keys from **`CLAWQL_HTTP_HEADERS`** still apply. See **`src/auth-headers.ts`**.

### Changed

- The **only** built-in default merge (no `CLAWQL_SPEC_PATHS` / `CLAWQL_BUNDLED_PROVIDERS` / `CLAWQL_PROVIDER` that selects a merge) is **`all-providers`**. Custom subset = **`CLAWQL_BUNDLED_PROVIDERS=…`** (ids) or **`CLAWQL_SPEC_PATHS=…`**.

### Breaking

- **`default-multi-provider` merged preset removed** — use **`CLAWQL_BUNDLED_PROVIDERS=…`**, or **`CLAWQL_SPEC_PATHS=…`**, for a smaller merge. **`CLAWQL_PROVIDER=google`**, **`atlassian`**, **`all-providers`** remain.
- **`CLAWQL_GOOGLE_CLOUD_SPECS`** and **`CLAWQL_GOOGLE_TOP50_SPECS`** no longer select a merged spec by themselves. Use **`CLAWQL_PROVIDER=google`**, **`CLAWQL_BUNDLED_PROVIDERS=google`**, or **`CLAWQL_SPEC_PATHS=…`**. (Workflows such as `npm run workflow:gcp-multi` set **`CLAWQL_PROVIDER=google`**.)
- **Merged Google Cloud preset** is **`CLAWQL_PROVIDER=google`**. The old id **`google-top50`** is accepted as a **deprecated alias** in bundled provider groups and in **`CLAWQL_BUNDLED_PROVIDERS`**.
- **Standalone Google single-file `CLAWQL_PROVIDER`** is removed: use merged **`google`**, or **`CLAWQL_SPEC_PATH`** / **`CLAWQL_DISCOVERY_URL`** for a single Discovery doc.
- **Helm / deploy defaults** that used **`google-top50`** use **`all-providers`**, **`google`**, or explicit list env as documented in **`values.yaml` / `values-docker-desktop.yaml`**.

## [3.4.1] - 2026-04-19

### Documentation

- **Docs site (`docs.clawql.com`) agent discovery:** **`/.well-known/api-catalog`** (RFC 9727 Linkset; **`service-desc`**, **`service-doc`**, **`status`** → **`/api/health`**), **`/.well-known/openid-configuration`** and **`/.well-known/oauth-authorization-server`** (OAuth/OIDC; Google defaults + env overrides), **`/.well-known/oauth-protected-resource`** (RFC 9728), **`/.well-known/mcp/server-card.json`** (MCP Server Card), **`/.well-known/agent-skills/index.json`** (Agent Skills Discovery v0.2.0; build script + published **`SKILL.md`** artifacts). **WebMCP:** client registration via **`navigator.modelContext.registerTool`** (`WebMcpRegister` — navigate, page context, scroll to section).

## [3.4.0] - 2026-04-18

### Added

- **Enterprise `audit` tool ([#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)):** optional MCP tool when **`CLAWQL_ENABLE_AUDIT=1`** — in-process ring buffer (`append` / `list` / `clear`); not on disk. Design: **[docs/mcp/enterprise-mcp-tools.md](docs/mcp/enterprise-mcp-tools.md)**. **Helm:** **`manifests/charts/clawql-mcp`** adds **`enableAudit`** (default **`false`**) → **`CLAWQL_ENABLE_AUDIT=1`**.

- **Cuckoo observability ([#30](https://github.com/danielsmithdevelopment/ClawQL/issues/30)):** **`CLAWQL_CUCKOO_METRICS=1`** records rebuild stats and optional lookup verification vs **`vault_chunk`**; **`GET /healthz`** with **`CLAWQL_HEALTHZ_MEMORY_ARTIFACTS=1`** adds **`cuckooMetrics`** and **`cuckooFilterPersistedAt`** when Cuckoo is enabled.
- **`memory_ingest` / `_INDEX_*`:** each ingest section includes a **Provenance** block; new notes get **`clawql_ingest_created`** in frontmatter; provider hub **`_INDEX_{Provider}.md`** adds **Summary**, **By folder** (paths + wikilinks), and **All notes (A–Z)** ([#68](https://github.com/danielsmithdevelopment/ClawQL/issues/68)).
- **`memory_ingest`:** optional **`merkleSnapshotBefore`**, **`merkleSnapshot`**, **`merkleRootChanged`**, and **`cuckooMembershipReady`** in the JSON result when **`CLAWQL_MERKLE_ENABLED`** / **`CLAWQL_CUCKOO_ENABLED`** apply and **`memory.db`** sync succeeds after a non-skipped write.
- **`ingest_external_knowledge`:** real imports — **`documents[]`** for bulk Markdown ( **`dryRun`** defaults **`true`**; max 50 files ) and optional **`source: "url"`** + **`url`** when **`CLAWQL_EXTERNAL_INGEST_FETCH=1`**; vault lock + **`memory.db`** sync + **`_INDEX_`** after writes ([#40](https://github.com/danielsmithdevelopment/ClawQL/issues/40)). No payload still returns roadmap **`stub`**; optional **`merkleSnapshot`** / **`cuckooMembershipReady`** when the sidecar is warm.
- **HTTP `GET /healthz`:** when **`CLAWQL_HEALTHZ_MEMORY_ARTIFACTS=1`**, optional **`merkleSnapshot`**, **`cuckooMembershipArtifactsEnabled`**, and (with Cuckoo) **`cuckooMetrics`** / **`cuckooFilterPersistedAt`** (not enabled by default — keeps probes fast).

### Changed

- **Local k8s auth script:** **`scripts/kubernetes/k8s-docker-desktop-set-mcp-auth.sh`** replaces the misleading GitHub-only name; it syncs **GitHub + optional Cloudflare + Google** tokens into Secret **`clawql-github-auth`**. **`scripts/kubernetes/k8s-docker-desktop-set-github-token.sh`** remains as a thin wrapper. Docs: **`docker/README.md`**, **`README.md`**, **`website` `/kubernetes`**.

- **`ingest_external_knowledge` (URL mode):** responses are formatted for the vault — **JSON** pretty-printed, **HTML** converted to Markdown via **node-html-markdown**, plain text fenced; frontmatter gains **`clawql_external_ingest_kind`**.

### CI

- **Prettier autofix:** optional repository secret **`PRETTIER_AUTOFIX_TOKEN`** (PAT with repo **Contents** write) used for checkout/push so the post-autofix commit triggers a full **CI** run (pushes with **`GITHUB_TOKEN`** do not re-run workflows).

### Documentation

- **[`docs/website/website-caching.md`](docs/website/website-caching.md)** — edge/browser caching for **`docs.clawql.com`**: **`next.config.mjs`** `Cache-Control` ( **`s-maxage`** / **`stale-while-revalidate`** ) and **`public/_headers`** for static assets.
- **Case study:** **[`docs/case_studies/cloudflare-docs-site-mcp-workflow.md`](docs/case_studies/cloudflare-docs-site-mcp-workflow.md)** — end-to-end **`docs.clawql.com`** deploy using **`search`**, **`execute`**, **`memory_recall`**, **`memory_ingest`**; failures (Worker **`fs`**, token scopes), fixes, and insights. Website: **`/case-studies/cloudflare-docs-mcp`**.
- **Case study:** **[`docs/case_studies/vault-memory-github-session-2026-04.md`](docs/case_studies/vault-memory-github-session-2026-04.md)** — vault **`memory_ingest`** batch, GitHub triage, prioritization, shipping **`audit`** ([#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)). Website: **`/case-studies/vault-memory-github-session-2026-04`**.
- **[`docs/roadmap/knowledge-lake-roadmap.md`](docs/roadmap/knowledge-lake-roadmap.md)** — product/technical roadmap for **full GitHub repo** ingest (code, docs, issues, configs) and **Notion / Confluence / Linear / Jira** connectors on top of the vault + **`memory.db`** pipeline.

## [3.3.0] - 2026-04-17

### CI

- **Helm / Kustomize:** **`workflow-scripts`** installs Helm **v3.17.0** and runs **`make lint-k8s-manifests`** (**`helm-lint`** + **`kustomize-local-lint`**).

- **Docker publish** (`.github/workflows/docker-publish.yml`): **daily** at **06:00 UTC** and **`workflow_dispatch`** — builds `docker/Dockerfile`, pushes to **`ghcr.io/danielsmithdevelopment/clawql-mcp`** with tags **`latest`**, **`nightly`**, **`sha-*`**, and **`nightly-YYYYMMDD`** on scheduled runs; GHA BuildKit cache enabled; **multi-platform** **`linux/amd64`** + **`linux/arm64`** (Docker Desktop on Apple Silicon).

- **Prettier autofix** job on **same-repo pull requests**: when the **Lint & format** job fails, applies **`npm run format`** and pushes a single commit **`style: apply Prettier [prettier-autofix]`** if there are diffs. **Loop guards:** job runs only when `lint` failed; skips if the actor is **`github-actions[bot]`**; skips if **`[prettier-autofix]`** is already in **HEAD**; does not commit when Prettier makes no changes. **Fork PRs** are excluded (token cannot push to forks).

### Changed

- **Helm chart** **`manifests/charts/clawql-mcp`**: **`enableCache`** defaults to **`true`** (sets **`CLAWQL_ENABLE_CACHE=1`**) so the in-process **`cache`** tool is registered unless **`--set enableCache=false`**.

- **`make local-k8s-mcp-delete`:** removes **`deployment/clawql-mcp-http`** and **`svc/clawql-mcp-http`** in **`clawql`** so **Helm** can install after a prior **`kubectl apply`** / Kustomize deploy; **`local-k8s-docker-desktop.sh`** prints this hint when **`helm upgrade`** fails.

- **`make local-k8s-up`:** defaults to **Helm** (**`manifests/charts/clawql-mcp/values-docker-desktop.yaml`**). **`CLAWQL_LOCAL_K8S_INSTALLER=kustomize`** uses **`manifests/kustomize/overlays/local`** (no Helm). **`vault.hostPath`** (Helm) / JSON patch (Kustomize) mount **`~/.ClawQL`**. **`CLAWQL_LOCAL_K8S_BUILD_IMAGE=1`** builds **`clawql-mcp:latest`** locally.
- **`memory_recall`:** when **`CLAWQL_MERKLE_ENABLED=1`**, JSON includes **`merkleSnapshot`**; when **`CLAWQL_CUCKOO_ENABLED=1`** and embeddings run, vector-ranked chunks are filtered by the Cuckoo membership filter with **`cuckooVectorChunksDropped`** ([#81](https://github.com/danielsmithdevelopment/ClawQL/issues/81)).
- **Developer tooling:** root **`npm run format`** / **`format:check`** now includes the docs site: **`npm run format --prefix apps/docs`** (Prettier on **`apps/docs/`** `mdx`/`ts`/`tsx`). **`.prettierignore`** no longer skips all of **`apps/docs/`**—only build artifacts (**`.next/`**, **`node_modules/`**, etc.). CI runs **`npm ci --prefix apps/docs`** before **`format:check`** so site Prettier plugins resolve.
- **Codegen:** **`pregenerate-graphql`** and **`pregenerate-google-top50-graphql`** use **`tsx`** (not Bun). Added **`npm run graphql`** → **`tsx src/graphql-proxy.ts`** for the standalone GraphQL proxy documented in the README.
- **`cache` tool:** storage is **in-process only** (no SQLite / no `CLAWQL_CACHE_DB_PATH`). Durable memory remains **`memory_ingest`** / **`memory_recall`**.
- **`cache` tool:** **LRU** eviction when **`CLAWQL_CACHE_MAX_ENTRIES`** is reached (default **10_000**); `get` / `set` move keys to most-recently-used.

### Added

- **Helm chart** **`manifests/charts/clawql-mcp`**: deploy **`clawql-mcp-http`** with configurable image (**GHCR** by default), Service (**LoadBalancer** / **ClusterIP**), optional **Ingress**, **`/vault`** via PVC or **`vault.hostPath`**, gRPC env toggles; **`values-docker-desktop.yaml`** for **`make local-k8s-up`**; **`make helm-lint`**. Docs: **`docs/deployment/helm.md`**; site: **`/helm`**.
- **Cuckoo filter + Merkle snapshot** for hybrid `memory.db` ([#25](https://github.com/danielsmithdevelopment/ClawQL/issues/25), [#37](https://github.com/danielsmithdevelopment/ClawQL/issues/37)): enable with **`CLAWQL_CUCKOO_ENABLED=1`** and **`CLAWQL_MERKLE_ENABLED=1`**; modules **`src/cuckoo-filter.ts`**, **`src/merkle-tree.ts`**, **`src/memory-artifacts.ts`**; helpers **`chunkIdMaybeInMemoryIndex`**, **`loadVaultMerkleSnapshotFromDb`**. Postgres migration **2** adds **`clawql_cuckoo_chunk_membership`** and **`clawql_vault_merkle`** when using **`CLAWQL_VECTOR_DATABASE_URL`**.
- **`cache` MCP tool** ([#75](https://github.com/danielsmithdevelopment/ClawQL/issues/75)): opt-in via **`CLAWQL_ENABLE_CACHE`**; operations **`set` / `get` / `delete` / `list` / `search`**; **in-process `Map` only** (not persisted — use **`memory_ingest`** / **`memory_recall`** for vault); **`CLAWQL_CACHE_MAX_VALUE_BYTES`** per value (default **1 MiB**). Implementation: [`src/clawql-cache.ts`](src/clawql-cache.ts).
- **`src/clawql-optional-flags.ts`**: Zod-validated optional feature flags (`ENABLE_GRPC`, `CLAWQL_EXTERNAL_INGEST`, planned **`CLAWQL_ENABLE_*`** for cache/schedule/notify/vision); **`src/external-ingest.ts`** uses the shared parser for **`CLAWQL_EXTERNAL_INGEST`**. See [#79](https://github.com/danielsmithdevelopment/ClawQL/issues/79).

### Documentation

- **`docs/deployment/helm.md`**: Helm install, values table, relationship to Kustomize.
- **`docs/benchmarks/archive/`**: short summaries + script links for archived workflow runs (formerly root `gcp-multi-test.md`, `multi-provider-test.md`, `TEST_RESULTS_2026-03-19.md`, and **`docs/JIRA_WORKFLOW_TOKEN_RESULTS_2026-03-19.md`**); benchmark stats JSON **`workflowOutput.source`** now points at the archive note.
- **`docs/mcp/cache-tool.md`**: canonical **`cache`** vs **`memory_*`**, LRU semantics, env vars, multi-replica; cross-links from **`docs/mcp/mcp-tools.md`**, **`docs/memory/memory-obsidian.md`**, **`docs/integrations/cursor-vault-memory.md`**, **`docs/deployment/deploy-k8s.md`**; website routes **`/cache`** and **`/tools`** (`apps/docs/src/app/cache`, `apps/docs/src/app/tools`) and nav/sitemap updated.
- **`docs/deployment/deploy-k8s.md`**: TLS/mTLS/mesh and observability notes for port **50051**; gRPC tracking remains on [#67](https://github.com/danielsmithdevelopment/ClawQL/issues/67).
- **`docs/mcp/mcp-tools.md`**: optional tool flags table + pointer to `clawql-optional-flags.ts`.

## [3.2.3] - 2026-04-16

### Fixed

- **Kubernetes:** **`dev`** and **`prod`** Kustomize overlays were patching **`clawql-mcp-http`** with **HTTP only**, so **gRPC 50051** was missing from the Service. Overlays now publish **`grpc` / 50051** like **base** and **local**, so **`model_context_protocol.Mcp`** is reachable on the Service IP without **`kubectl port-forward`**.
- **`mcp-grpc-transport`:** decode **`google.protobuf.Struct`** when **`fields`** is a **`Map`** (not only a plain object), so **`CallTool`** tool arguments such as **`memory_recall`** `query` are not dropped on the server.
- **`mcp-grpc-transport`:** patch **`@grpc/proto-loader`** **`FileDescriptorProto`** output used for **`grpc.reflection.v1.ServerReflection`** so strict clients (**grpcurl**, **`jhump/protoreflect`**) resolve map entries, cross-package **`type_name`**, and well-known type dependencies correctly.

### Added

- **`scripts/dev/grpc-memory-recall.mjs`:** call **`memory_recall`** via **`model_context_protocol.Mcp/CallTool`** with **protobufjs**-encoded **`google.protobuf.Struct`** tool arguments (avoids losing nested **`Value`** fields when using **`@grpc/proto-loader`** serialization alone).
- **Tests:** **`src/grpc-memory-tools.test.ts`** exercises **`memory_ingest`** and **`memory_recall`** over gRPC **`CallTool`** (protobufjs request encoding, temp vault + minimal OpenAPI spec).
- **`packages/mcp-grpc-transport`:** **`proto-loader-reflection-patch`** module and tests (**`proto-loader-reflection-patch.test.ts`**, **`mcp-protobuf-struct.test.ts`**).
- **Documentation site (`apps/docs/`):** **`sitemap.xml`**, **`robots.txt`**, canonical site URL helper (**`NEXT_PUBLIC_SITE_URL`** / **`VERCEL_URL`**), richer page metadata for SEO, **gRPC and Kubernetes** reference card.

### Changed

- **Dependency:** **`mcp-grpc-transport`** **`^0.1.2`** (reflection descriptor patches; **protobufjs** for **`Struct`** tooling in scripts and tests).

### Documentation

- **`docs/deployment/deploy-k8s.md`**, **`docker/README.md`**, root **`README.md`**, **`packages/mcp-grpc-transport/README.md`**: document dual **http** + **grpc** Service ports and when port-forward is still useful.
- **Cursor:** **`.cursor/rules/clawql-vault-memory.mdc`**, **`.cursor/skills/clawql-vault-memory/`**, and **`docs/integrations/cursor-vault-memory.md`** — project rule, skill, and guide for **`memory_ingest`** / **`memory_recall`** in Cursor.

## [3.2.1] - 2026-04-17

### Fixed

- **Docker / Kubernetes:** the Distroless runtime copied **`node_modules`** but not **`packages/mcp-grpc-transport`**, so the workspace symlink **`node_modules/mcp-grpc-transport`** pointed at a missing path and **`clawql-mcp-http`** crashed with **`ERR_MODULE_NOT_FOUND`**. The Dockerfile now copies **`packages/mcp-grpc-transport`** next to **`node_modules`**.

## [3.2.0] - 2026-04-16

### Added

- **Optional gRPC MCP ([#67](https://github.com/danielsmithdevelopment/ClawQL/issues/67)):** depends on **[`mcp-grpc-transport`](https://www.npmjs.com/package/mcp-grpc-transport)** **`^0.1.0`** (also developed in [`packages/mcp-grpc-transport`](packages/mcp-grpc-transport)). When **`ENABLE_GRPC=1`**, **`clawql-mcp-http`** starts **`maybeStartGrpcMcpServer`** with a shared **`createRegisteredMcpServer`** factory so stdio, Streamable HTTP, and gRPC expose the same tools. Listens on **`GRPC_PORT`** (default **50051**): **`grpc.health.v1.Health`**, **`model_context_protocol.Mcp`**, **`mcp.transport.v1.Mcp.Session`**; optional **`ENABLE_GRPC_REFLECTION=1`**. See root **[README](README.md)** and **[`packages/mcp-grpc-transport/README.md`](packages/mcp-grpc-transport/README.md)**.
- **`mcp-grpc-transport` — `Mcp.Session` (JSON-RPC stream):** **`JsonRpcLine`** optional **`related_request_id`** / **`resumption_token`**; **`GrpcMcpSessionTransport`** supplies **`MessageExtraInfo.requestInfo.headers`** and **`authInfo`** when **`Authorization: Bearer`** is present; **`sessionId`** from **`mcp-session-id`** metadata.
- **`mcp-grpc-transport` — protobuf MCP parity:** **`CancelTask`**, list **pagination**, **`common.log_level`**, **`notifications/message`** → **`log_message`**, metadata routing hints, **`CallTool`** **`task_id`** / progress, **`dependent_requests`** helpers (**`runUnaryWithDependents`**, **`fulfillDependentRequests`**), etc.
- **Kustomize:** **`manifests/kustomize/overlays/grpc-enabled/`** sets **`ENABLE_GRPC=1`** and uses **Kubernetes `grpc`** readiness/liveness probes on port **50051**.

### Changed

- **`clawql-mcp` dependency:** **`mcp-grpc-transport`** is **`^0.1.0`** from the npm registry (workspace-compatible for local **`npm install`** in this repo).

## [3.1.0] - 2026-04-16

### Added

- **MCP `ingest_external_knowledge` ([#40](https://github.com/danielsmithdevelopment/ClawQL/issues/40)):** stub tool + **`CLAWQL_EXTERNAL_INGEST=1`** opt-in for roadmap JSON (no network I/O). Documents how future bulk imports into the vault would align with **`memory_ingest`** / **`memory_recall`** / **`memory.db`**. See **[`docs/mcp/external-ingest.md`](docs/mcp/external-ingest.md)**.
- **Vault provider index ([#38](https://github.com/danielsmithdevelopment/ClawQL/issues/38)):** after successful **`memory_ingest`**, **`updateProviderIndexPage`** writes **`_INDEX_{Provider}.md`** under the recall scan root (default **`Memory/_INDEX_ClawQL.md`**) with **`[[wikilinks]]`** to scanned notes. **Content fingerprint** in an HTML comment skips rewrites when the list is unchanged (avoids NFS/git noise). Disable with **`CLAWQL_MEMORY_INDEX_PAGE=0`**; set **`CLAWQL_MEMORY_INDEX_PROVIDER`** for the label/filename. Module: **`src/memory-provider-index.ts`**.
- **Hybrid `memory_recall` (issues [#26](https://github.com/danielsmithdevelopment/ClawQL/issues/26), [#28](https://github.com/danielsmithdevelopment/ClawQL/issues/28)):** pluggable **vector backends** — **`CLAWQL_VECTOR_BACKEND=sqlite`** stores float32 vectors in **`vault_chunk.embedding`** (sql.js; in-process cosine KNN), or **`postgres`** stores vectors in **Postgres + pgvector** (`clawql_memory_chunk_vector`, cosine via `<=>`) using **`CLAWQL_VECTOR_DATABASE_URL`**. Same OpenAI-compatible **`/embeddings`** pipeline (**`CLAWQL_EMBEDDING_*`**). Dependency: **`pg`** for the Postgres backend.
- **Issue [#28](https://github.com/danielsmithdevelopment/ClawQL/issues/28) (operator / MCP):** **[`docs/memory/memory-db-hybrid-implementation.md`](docs/memory/memory-db-hybrid-implementation.md)** §7 now lists **`CLAWQL_VECTOR_*`**, **`CLAWQL_EMBEDDING_*`**, **`CLAWQL_MEMORY_VECTOR_*`**, optional **`CLAWQL_MCP_LOG_TOOLS`** (shape-only logging for **`memory_ingest`** / **`memory_recall`**), and **reserved** **`CLAWQL_CUCKOO_*`** (pending [#25](https://github.com/danielsmithdevelopment/ClawQL/issues/25)). **`.env.example`** documents the same.

### Changed

- **CI & supply chain:** ESLint + Prettier for `src/` and selected docs; Vitest **coverage** in CI; GitHub Actions pinned to commit SHAs; **Dependabot** for npm and GitHub Actions; **CodeQL** (JavaScript/TypeScript) on push/PR + weekly; weekly **`npm audit --audit-level=high`** (manual dispatch supported). **`npm audit fix`** applied so the audit job starts green. **Layout:** lint and **ShellCheck + actionlint** run in parallel; the **test matrix** waits for both (**fail early**); matrix **`fail-fast: true`** cancels remaining Node versions on first failure; **ESLint / Prettier** use restored caches in CI; **CodeQL** stays in its own workflow so **scheduled** scans do not run the full matrix.
- **Dependencies (major):** TypeScript 6, ESLint 10, Zod 4, Express 5 (aligned with **`@modelcontextprotocol/sdk`**), Prettier 3.8, **`@graphql-mesh/utils`** and **graphql** patch bumps; **GitHub Actions** pinned to **checkout** v6, **setup-node** v6, **codeql-action** v4; dev **`@types/node`** 22. MCP **`execute`** tool args use **`z.record(z.string(), z.unknown())`** for Zod 4.
- **Docs:** **[`docs/memory/memory-obsidian.md`](docs/memory/memory-obsidian.md)**, **[`docs/memory/vector-search-design.md`](docs/memory/vector-search-design.md)**, **[`docs/memory/memory-db-hybrid-implementation.md`](docs/memory/memory-db-hybrid-implementation.md)**, and **[`docs/memory/memory-db-schema.md`](docs/memory/memory-db-schema.md)** now describe **`memory_recall`** as hybrid (lexical + optional OpenAI-compatible embeddings + wikilinks), **`vault_chunk`** vectors when enabled, and distinguish **shipped** vault vectors from **future** spec **`search`** semantics.
- **Hybrid memory architecture:** **[`docs/memory/hybrid-memory-backends.md`](docs/memory/hybrid-memory-backends.md)** documents SQLite-as-default beside vault files, optional Postgres for scale, versioned **`clawql_pg_schema_migrations`**, and hooks for future **Cuckoo** / **Merkle** data. **`embeddingVectorDimension()`** lives in **`memory-embedding.ts`**; stdio + HTTP entrypoints register **Postgres pool shutdown** on **`SIGINT`/`SIGTERM`**.
- **Vector backend parity:** with **`postgres`**, embeddings default to **dual-write** into **`vault_chunk.embedding`** (opt out with **`CLAWQL_MEMORY_VECTOR_DUAL_WRITE=0`**). **`memory_recall`** tries **pgvector** first, then in-process ranking over **`memory.db`** BLOBs when present. **SQLite `memory.db` is still optional** (`CLAWQL_MEMORY_DB=0` or no vault disables it entirely).
- **`effectiveVectorBackend()`:** **`CLAWQL_VECTOR_BACKEND=postgres`** without **`CLAWQL_VECTOR_DATABASE_URL`** now **falls back to SQLite vectors** (with a one-time warning) instead of disabling embeddings. **[`docs/memory/hybrid-memory-backends.md`](docs/memory/hybrid-memory-backends.md)** documents tradeoffs (sqlite vs postgres, dual-write, fallback).

## [3.0.1] - 2026-04-16

### Fixed

- **Packaging:** `npm run build` now removes **`dist/`** before **`tsc`**, so deleted source files do not leave stale **`dist/*.js`** in the published tarball (fixes stray artifacts from the 3.0.0 refactor).

## [3.0.0] - 2026-04-16

### Breaking

- **Unified GraphQL only ([#34](https://github.com/danielsmithdevelopment/ClawQL/issues/34)):** The standalone **`clawql-graphql`** npm binary and split-process deployment using **`GRAPHQL_URL`** are removed. Single-spec **`execute`** always uses in-process OpenAPI→GraphQL; **`clawql-mcp-http`** exposes **`/graphql`** on the same port as **`/mcp`**. Docker Compose, Kubernetes, and Cloud Run templates deploy **one** workload. Remove any second GraphQL container/service and unset **`GRAPHQL_URL`**, **`CLAWQL_COMBINED_MODE`**, and **`CLAWQL_GRAPHQL_EXTERNAL_URL`** if you had added them during the migration period.

### Added

- **`memory.db`** (SQLite via **sql.js**) colocated with the vault: **`vault_document`**, **`vault_chunk`** (`paragraph_v1` chunking contract), and **`wikilink_edge`** rows; rebuilt after successful **`memory_ingest`**, merged into **`memory_recall`** wikilink traversal when enabled. Operator reference: **`docs/memory/memory-db-schema.md`**.

## [2.0.0] - 2026-04-14

### Breaking

- **Default bundled API merge** (when no `CLAWQL_SPEC_PATH`, `CLAWQL_SPEC_URL`, `CLAWQL_DISCOVERY_URL`, `CLAWQL_SPEC_PATHS`, or `CLAWQL_PROVIDER` is set): the third merged vendor is now **GitHub** instead of **Jira**. Search hits and `operationId` availability change accordingly. The `default-multi-provider` preset matches this bundle. To approximate the previous mix or add Jira back, set **`CLAWQL_PROVIDER=all-providers`**, **`CLAWQL_PROVIDER=atlassian`**, and/or **`CLAWQL_SPEC_PATHS`** explicitly (see README and `.env.example`).

### Added

- **MCP tools** **`sandbox_exec`** (Cloudflare Sandbox via optional bridge Worker), **`memory_ingest`**, and **`memory_recall`** when **`CLAWQL_OBSIDIAN_VAULT_PATH`** is set (Obsidian vault; validated at startup when configured).
- **HTTP MCP**: CORS support for browser clients (`CLAWQL_CORS_ALLOW_ORIGIN`), Cloudflare Worker proxy notes, and related K8s/script alignment.
- **Per-vendor auth** for merged calls: prefer **`CLAWQL_GOOGLE_ACCESS_TOKEN`**, **`CLAWQL_CLOUDFLARE_API_TOKEN`**, and **`CLAWQL_GITHUB_TOKEN`** where applicable; **`GOOGLE_ACCESS_TOKEN`** is for Google Discovery slugs only (not mixed with other providers). **`CLAWQL_BEARER_TOKEN`** is scoped to GitHub, Cloudflare, Atlassian/Jira, and optional Tika/Gotenberg — not Slack, Sentry, n8n, or GCP slugs (see `.env.example` and **`src/auth-headers.ts`**).
- **ClawQL documentation site** under `apps/docs/` (branding, deployment notes).
- **Design docs** for future vector search (SQLite / Postgres backends).

### Changed

- **Centralized auth header** resolution for `execute` / REST paths (`auth-headers` helpers and tests).
- **Deploy templates**: Kubernetes starter and Cloud Run examples aligned with vault path and sandbox-related environment variables.

### Docs

- Full MCP surface documented (**`docs/mcp/mcp-tools.md`** and README cross-links); ClawQL Parity v1 marked complete for unified MCP vs ClawQL-Agent.

## [1.0.2] - 2026-04-06

- `execute`: default output fields for GitHub pulls; honor `fields` on REST and multi-spec paths (git `4f80846` and related PRs).

## [1.0.1] - 2026-04-06

- Patch release on npm between 1.0.0 and 1.0.2.

## [1.0.0] - 2026-03-26

- Initial public publish of **`clawql-mcp`**.
