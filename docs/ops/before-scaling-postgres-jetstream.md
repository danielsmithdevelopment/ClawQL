# Before scaling — Postgres JSON stores + JetStream (operator checklist)

**Status:** Post-go-live stretch — **does not block** launch.  
**Audience:** Operators / agents preparing multi-replica Cloud or Helm fleets.  
**Does not:** Perform production deploys, cutovers, or invent live infrastructure.

Atomic JSON under `$CLAWQL_HOME` is launch-safe for a **single writer host**. Scaling beyond one writer (or multi-replica MCP Events / mandate consume) needs shared durable stores and JetStream. Code already **fail-closes** for several of these gates; this doc is the operator checklist and migration inventory.

## Related (shipped)

| Topic                                              | Where                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JetStream before multi-replica (release bar)       | [`docs/release/v8.0.0-checklist.md`](../release/v8.0.0-checklist.md) § Managed JetStream                                                                            |
| Spec: JetStream / SSE resume / webhook queue group | [`docs/specs/inference/gateway-ladder-v0.1.md`](../specs/inference/gateway-ladder-v0.1.md) · [`docs/specs/mcp/mcp-events-v0.1.md`](../specs/mcp/mcp-events-v0.1.md) |
| Pending Postgres (mandate consume)                 | [`docs/specs/risk/execute-pause-resume-v0.1.md`](../specs/risk/execute-pause-resume-v0.1.md) · [ADR 0014](../adr/0014-formal-methods-tla-lean.md)                   |
| Postgres DDL rollback (forward-only)               | [`docs/deployment/postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md)                                                                    |
| Design note (JSON ≠ multi-replica DB)              | [`docs/design/clawql-optimization-review-index.md`](../design/clawql-optimization-review-index.md) § Before scaling                                                 |
| Helm NATS JetStream                                | [`docs/deployment/helm.md`](../deployment/helm.md)#nats-jetstream-deep-dive                                                                                         |
| Release-facing short list                          | [`docs/release/before-scaling-checklist.md`](../release/before-scaling-checklist.md)                                                                                |

---

## 1. JetStream — managed / multi-replica (already fail-closed)

**Code:** `assertEventStreamPublisherForManagedEffect` in `packages/clawql-mcp-events` runs at `makeMcpEventsService` construction.

**Required when any of:**

| Signal                  | Env / Helm                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| Explicit                | `CLAWQL_EVENTS_REQUIRE_JETSTREAM=1`                                                               |
| Managed / cloud surface | `CLAWQL_CONSOLE_SURFACE=managed\|cloud` or `CLAWQL_MANAGED_GATEWAY=1`                             |
| Multi-replica           | `CLAWQL_GATEWAY_REPLICAS` &gt; `1` (Helm sets this when `replicaCount` &gt; 1)                    |
| Helm opt-in             | `eventsRequireJetstream: true` (also auto when `replicaCount` &gt; 1 or `managedGateway.enabled`) |

**Operator checklist (no deploy invented here):**

1. [ ] NATS with JetStream reachable (`CLAWQL_NATS_URL` / chart `nats.enabled` or external URL).
2. [ ] Host wires `eventStreamPublisher` into MCP Events / inference events (not the in-process ring buffer alone).
3. [ ] Webhook delivery workers join queue group **`clawql-events-webhook`** (exactly one delivery per event across replicas).
4. [ ] SSE `Last-Event-ID` resume maps to the **JetStream sequence**, not a per-process buffer.
5. [ ] Confirm fail-closed: with the require flag set and publisher missing, service construction throws (unit coverage in `clawql-mcp-events`).
6. [ ] Do **not** expose NATS to customers — `/events` remains the governed edge.

**If JetStream is not ready:** keep `replicaCount: 1` and leave `eventsRequireJetstream` / managed surface unset. Do not scale Events/MCP replicas on ring buffers.

---

## 2. Pending executions — `CLAWQL_PENDING_*` (already fail-closed)

**Code:** `requiresSharedPendingPostgres` / `pendingStoreBackend` in `packages/clawql-api`. Multi-node gateway signals **force** postgres (explicit `CLAWQL_PENDING_STORE=sqlite|file` is ignored). Opening postgres without `CLAWQL_PENDING_DATABASE_URL` throws. Console surface alone (`CLAWQL_CONSOLE_SURFACE=managed`) does not force postgres — single-node managed / D6b wire may keep sqlite.

**Required when any of:**

| Signal        | Env / Helm                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------- |
| Explicit      | `CLAWQL_PENDING_REQUIRE_POSTGRES=1`                                                               |
| Managed GW    | `CLAWQL_MANAGED_GATEWAY=1`                                                                        |
| Multi-replica | `CLAWQL_GATEWAY_REPLICAS` &gt; `1`                                                                |
| Helm          | `pendingRequirePostgres` / `replicaCount` &gt; 1 / `managedGateway.enabled` → inject require flag |

**Operator checklist:**

1. [ ] Provision a Postgres database dedicated (or schema-isolated) for pending executions.
2. [ ] Set `CLAWQL_PENDING_DATABASE_URL` (Helm: `pendingDatabaseUrl`) — chart also sets `CLAWQL_PENDING_STORE=postgres` when the URL is set.
3. [ ] Confirm consume uses conditional `UPDATE … WHERE … AND expires_at > NOW() RETURNING` (cross-replica safe).
4. [ ] Single-node self-host may keep SQLite; do not use SQLite across nodes or shared emptyDir without a single writer.

**Agentable env check (local / CI pod, not a production cutover):**

```bash
node scripts/ops/before-scaling-env-check.mjs
# Optional: inventory known JSON paths under a home
node scripts/ops/before-scaling-env-check.mjs --home "$CLAWQL_HOME"
```

---

## 3. `$CLAWQL_HOME` JSON stores → Postgres (post-go-live migration)

These stores use atomic write + fail-closed corrupt reads today. They remain **single-writer-host** until migrated. Treat as an inventory for a later shared durable backend — **not** a launch blocker.

### Auth / identity (priority for Cloud multi-writer)

| Path (under `$CLAWQL_HOME`)                              | Package / role                                      |
| -------------------------------------------------------- | --------------------------------------------------- |
| `Auth/identities.json`                                   | `clawql-auth` identity store                        |
| `Auth/api-keys.json`                                     | Issued API keys                                     |
| `Auth/account-deletion-jobs.json`                        | Org / account deletion jobs (`clawql-payments`)     |
| `Dashboard/runner-channel/<runnerId>/commands.json`      | Paired-computer command queue                       |
| `Dashboard/runner-channel/<runnerId>/events-cursor.json` | Last applied runner event sequence                  |
| `Dashboard/agent-chat-partials/<sessionId>.json`         | Partial reply text while a runner turn is streaming |

### Payments / billing

| Path                                                 | Role                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| `Payments/credits-ledger.json`                       | Legacy shared credits ledger, read only while a tenant is migrated  |
| `Payments/credits-balances/<tenantId>.json`          | One tenant credit balance                                           |
| `Payments/credits-history/<tenantId>/<entryId>.json` | One append-only credit history row                                  |
| `Payments/credits-transfers/<transferId>.json`       | Transfer record written before either side moves                    |
| `Payments/org-credits.json`                          | Org pool + membership                                               |
| `Payments/directory.json`                            | Pay-by-email / username directory                                   |
| `Payments/contacts.json`                             | Contacts                                                            |
| `Payments/money-requests.json`                       | Money requests                                                      |
| `Payments/usage.json`                                | Plan entitlements / usage                                           |
| `Payments/step-up-totp.json`                         | Step-up secrets (mode `0600`)                                       |
| `Payments/accounting-map.json`                       | Optional CoA overrides                                              |
| Other `Payments/*.json`                              | Wallets, MPP intents, compensation, etc. — inventory before cutover |

### Inference / network (when those surfaces scale)

| Path                                                                 | Role                   |
| -------------------------------------------------------------------- | ---------------------- |
| `Inference/virtual-keys.json`                                        | Virtual keys + budgets |
| `Inference/tier-map.json` / `fallback-chains.json` / `pipeline.json` | Escalation / pipeline  |
| `network/registry/orgs/<orgId>/gateways.json`                        | Gateway registry       |
| `agents/registry/orgs/<orgId>/instances.json`                        | Agent instances        |

### Already on (or optional) Postgres

| Concern                  | Env / package                                              |
| ------------------------ | ---------------------------------------------------------- |
| Hybrid memory / vectors  | `clawql-memory` migrations (`clawql_pg_schema_migrations`) |
| Inference gateway tables | `clawql-inference` migrations                              |
| Ouroboros lineage        | `CLAWQL_OUROBOROS_DATABASE_URL`                            |
| Pending mandate consume  | `CLAWQL_PENDING_DATABASE_URL` (this checklist §2)          |
| Surveillance (opt-in)    | `CLAWQL_SURVEILLANCE_DATABASE_URL`                         |

### Migration helper checklist (incremental — eng later)

Do **not** rewrite stores in this stretch. When an eng PR migrates a store:

1. [ ] Expand: add Postgres table + dual-read or dual-write behind a flag.
2. [ ] Preserve fail-closed corrupt / missing semantics (no empty degrade).
3. [ ] Forward-only DDL per [`postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md); Manual reverse for non-additive steps.
4. [ ] Import path: one-shot JSON → Postgres tool or documented `psql` + verify row counts.
5. [ ] Cut readers; then contract file path (or keep file as cold backup only).
6. [ ] Update this inventory table when a store leaves the JSON list.

---

## 4. Scaling decision matrix

| Goal                                                 | Blocker until ready        | Safe interim                     |
| ---------------------------------------------------- | -------------------------- | -------------------------------- |
| `replicaCount` &gt; 1 for MCP with Events / webhooks | JetStream + publisher (§1) | Stay at 1 replica                |
| Multi-node mandate resume / execute                  | Pending Postgres URL (§2)  | Single node + SQLite             |
| Multi-writer Cloud console / billing / API keys      | JSON → shared DB (§3)      | Single writer host + atomic JSON |
| Schema rollback of any Postgres package              | Restore / PITR policy      | Forward-only migrations only     |

---

## 5. Explicit non-goals

- No production deploy, Helm upgrade, or DNS cutover from this checklist alone.
- No claim that JSON stores are multi-replica-safe.
- No competitor or capacity SLA statements without measured evidence.
