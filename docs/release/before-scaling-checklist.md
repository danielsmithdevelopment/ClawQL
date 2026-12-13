# Before scaling — short checklist (post-go-live stretch)

**Does not block launch.** Full operator inventory + migration notes: [`docs/ops/before-scaling-postgres-jetstream.md`](../ops/before-scaling-postgres-jetstream.md).

## Gates already in code (verify before `replicaCount` &gt; 1)

- [ ] **JetStream:** `CLAWQL_EVENTS_REQUIRE_JETSTREAM=1` and/or managed surface / `CLAWQL_GATEWAY_REPLICAS` &gt; 1 → `EventStreamPublisher` required at MCP Events construction; webhook queue group `clawql-events-webhook`; SSE resume = JetStream sequence.
- [ ] **Pending Postgres:** managed / multi-replica / `CLAWQL_PENDING_REQUIRE_POSTGRES=1` → backend forced to postgres; `CLAWQL_PENDING_DATABASE_URL` required (Helm `pendingDatabaseUrl`).
- [ ] **Helm:** `eventsRequireJetstream` or `replicaCount` &gt; 1 or `managedGateway.enabled` injects `CLAWQL_EVENTS_REQUIRE_JETSTREAM=1`; managed gateway also injects `CLAWQL_MANAGED_GATEWAY=1`.

## Agentable prep (no Human ops deploy)

```bash
node scripts/ops/before-scaling-env-check.mjs
node scripts/ops/before-scaling-env-check.mjs --home "${CLAWQL_HOME:-$HOME/.clawql}"
```

## Still post-go-live (do not invent cutovers)

- [ ] Migrate `$CLAWQL_HOME` Auth/Payments JSON stores to shared Postgres (or equivalent) before multi-writer Cloud — inventory in the ops doc §3.
- [ ] Keep Postgres DDL forward-only; rollback = restore/PITR ([`postgres-migration-rollback.md`](../deployment/postgres-migration-rollback.md)).
