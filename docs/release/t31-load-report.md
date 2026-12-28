# T31 Step 7 — OPS-09 Full 10-Minute Load Test Report

Real measured results from `scripts/load/t31-ops09-load.mjs` executed for a full **10-minute (600 s)** sustained soak using the exact per-service Helm chart Postgres pool caps (`console = 16`, `gateway = 8`) against the built Next.js production console (`apps/dashboard`), built MCP HTTP gateway (`dist/http/mcp-http-server.js`), and live Postgres 16 (`postgres:16-alpine`).

## Test Run Metadata

| Field               | Value                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run Timestamp (UTC) | `2026-12-28T01:31:52.944Z` to `2026-12-28T01:42:23.902Z`                                                                                                                       |
| Harness Command     | `node scripts/load/t31-ops09-load.mjs --duration-sec 600 --users 50 --rps 20 --runners 200 --terminals 20 --streams 100 --json-out /tmp/t31-ops09-10m-chart-pools-report.json` |
| Runtime             | Node.js `v22.24.0` on `linux/x64`                                                                                                                                              |
| Console Service     | Built Next.js 16.4.5 production server (`apps/dashboard`, hosted multi-tenant mode, `CLAWQL_STATE_PG_POOL_MAX=16`, `CLAWQL_METRICS_TOKEN` enforced)                            |
| Gateway Service     | Built `clawql-mcp-http` (`dist/http/mcp-http-server.js`, API key auth, `CLAWQL_STATE_PG_POOL_MAX=8`, authenticated + rate-limited `/metrics`)                                  |
| Backing Store       | Postgres 16 (`postgres:16-alpine`, `clawql_state` + append-only `clawql_audit_chain` with forced RLS)                                                                          |

## Postgres Connection Budget Formula (Helm Chart Defaults)

Each console and gateway process maintains **2 pools** (`clawql_state_app` tenant pool + `clawql_state_system_login` system pool), each capped by `CLAWQL_STATE_PG_POOL_MAX`. Size replicas and per-service pool caps using:

```text
total_connections =
  (console_replicas * 2 * dashboard.managed.statePgPoolMax)
  + (gateway_replicas * 2 * dashboard.managed.gatewayStatePgPoolMax)
  + backup_migration_admin_headroom
  <= postgres_max_connections
```

With the Helm chart values in `manifests/charts/clawql-mcp/values-managed-production.yaml`:

- Console: `dashboard.managed.statePgPoolMax = 16` -> `2 consoles × 2 pools × 16 = 64` connections
- Gateway: `dashboard.managed.gatewayStatePgPoolMax = 8` -> `2 gateways × 2 pools × 8 = 32` connections
- **Combined 2+2 deployment peak:** **`96` connections**, leaving **24–54 connections of headroom** for daily backups (`pg_dump`/`pg_dumpall`), migrations, and operator admin sessions on a standard `120–150` `max_connections` managed Postgres plan (or pair with PgBouncer transaction pooling when scaling beyond 2+2 replicas).

## Bottlenecks Found and Fixed Before This Run

The initial pre-optimization run revealed two severe production bottlenecks under 200 concurrent runners and 100 simultaneous SSE chat streams (68.8 s median / 84.5 s max runner poll exceeding the 40 s runner timeout, and 5.6 s avg / 8.4 s max first SSE output):

1. **Per-transaction Postgres catalog checks & pool sizing (`packages/clawql-core/src/utils/postgres-json-state.ts`):** `STATE_POOL_MAX` was hardcoded to `8`, and `withRoleTransaction` ran 3–5 uncached `pg_roles` / `pg_class` / `pg_has_role` system-catalog queries before every `BEGIN`. Made pool size configurable per service via `CLAWQL_STATE_PG_POOL_MAX` (default `16`, Helm sets `16` console / `8` gateway) and cached login-role assertions per `(poolUrl, kind)` for 30 s (cleared on pool reset).
2. **Runner long-poll duplicate reads & 200-way `runners.json` CAS storm (`apps/dashboard/src/lib/managed/live/runners.ts`, `runner-channel.ts`):** `authenticateRunnerTokenEffect({ touch: false })` read `runners.json` and `org-credits.json` twice per check; `acknowledgeAndListRunnerCommandsWithStateEffect` read `commands.json` twice every 300 ms; and 200 runners finishing their 25 s long-poll simultaneously triggered 200 conflicting CAS writes to one `runners.json` row. Eliminated the duplicate reads, throttled in-loop re-auth to 2 s while bounding sleep to remaining deadline, and added 40 ms per-org write coalescing (`pendingRunnerTouchBatches`) so concurrent `lastSeenAt` touches commit in one atomic CAS write.
3. **SSE streaming connect duplicate reads (`apps/dashboard/src/app/api/managed/agent-chat/stream/route.ts`):** Reused the already-loaded authorized session for the initial snapshot instead of re-reading Postgres, and ran `expireRunnerCommandsForSessionEffect` (only when a turn is active) in parallel with `readAgentChatPartialEffect`.

## SLO Summary (Full 10-Minute Soak — Chart Pool Caps `16 / 8`)

| Target (`OPS-09`)                                      | Hard SLA Threshold                                              | Measured Result                                                   | Status |
| ------------------------------------------------------ | --------------------------------------------------------------- | ----------------------------------------------------------------- | ------ |
| Console latency (50 users @ 20 req/s, 10 min)          | p95 < 500 ms                                                    | **31.85 ms**                                                      | PASS   |
| Gateway overhead latency (50 users @ 20 req/s, 10 min) | p95 < 300 ms                                                    | **11.74 ms**                                                      | PASS   |
| HTTP error rate (Phase 1, 12,000 requests)             | < 0.5%                                                          | **0.000%** (0 / 12,000)                                           | PASS   |
| Audit parity & integrity                               | entries == calls made, hash chain verified                      | **6,000 == 6,000**, `chainVerified: true`                         | PASS   |
| Connected runners (Phase 2, 25 s long-poll)            | 200 / 200 connected, < 0.5% error, **max poll < 35 s**          | **200 / 200**, 0.000% errors, **p50 25.76 s / max 25.91 s**       | PASS   |
| Open terminals (Phase 3)                               | 20 / 20 open, < 0.5% error                                      | **20 / 20** (60 / 60 ops), 0.000% errors, **p95 430.84 ms**       | PASS   |
| Streaming chats (Phase 4, 100 simultaneous SSE)        | 100 / 100 active, < 0.5% error, **max first output < 2,000 ms** | **100 / 100**, 0.000% errors, **avg 930.18 ms / max 1,288.48 ms** | PASS   |

## Phase-by-Phase Measured Results

### Phase 1 — 50 Concurrent Users @ 20 req/s for 10 Minutes (600 s)

- Total requests: `12,000` in `599.96 s` (`20.00 req/s` achieved)
- Total errors: `0` (`0.000%`)
- Audit chain verification: `6,000` sealed rows in `clawql_audit_chain` matching `6,000` gateway calls made (`verifyHashChain` with `requireGenesis: true` passed)

| Surface                                                     | Count | Min     | p50      | p95          | p99      | Max       | Avg      |
| ----------------------------------------------------------- | ----- | ------- | -------- | ------------ | -------- | --------- | -------- |
| Console (`/api/managed/agent-chat`, `/api/status`, pool=16) | 6,000 | 2.44 ms | 14.92 ms | **31.85 ms** | 43.93 ms | 483.72 ms | 14.12 ms |
| Gateway (`/health` API key auth + audit seal, pool=8)       | 6,000 | 3.43 ms | 4.95 ms  | **11.74 ms** | 20.41 ms | 73.20 ms  | 6.20 ms  |

### Phase 2 — 200 Connected Runners

- Verified `POST /api/runner/v1/hello` handshake followed by `200` simultaneous 25 s long-poll connections to `GET /api/runner/v1/commands`.
- Connected runners: **200 / 200** (`0` errors, `0.000%` error rate)
- Wall time: `26.01 s`
- Poll completion latency (includes the intentional 25,000 ms server long-poll hold; real runners time out at 40,000 ms, harness fails above 35,000 ms):
  - Min: `25,350.56 ms` | p50: **`25,760.72 ms`** | p95: **`25,891.66 ms`** | p99: `25,905.09 ms` | Max: **`25,905.64 ms`** | Avg: `25,683.05 ms`

### Phase 3 — 20 Open Terminals

- Concurrent active sessions: **20 / 20** (`60` authenticated `pty_status` operations against Postgres-backed `agent-chat-terminals`)
- Errors: `0` (`0.000%`)
- Wall time: `0.64 s`
- Latency: Min `20.19 ms` | p50 **`125.81 ms`** | p95 **`430.84 ms`** | p99 `566.71 ms` | Max `566.71 ms` | Avg `172.88 ms`

### Phase 4 — 100 Concurrent Streaming Chats (SSE)

- Concurrent `GET /api/managed/agent-chat/stream?sessionId=...` connections opened simultaneously: **100 / 100** delivered live `text/event-stream` frames and stayed open without drops.
- Errors: `0` (`0.000%`)
- Wall time: `1.59 s`
- First chat output latency (TTFE; harness fails if any stream exceeds 2,000 ms):
  - Min: `321.69 ms` | p50: **`1,020.97 ms`** | p95: **`1,258.01 ms`** | p99: `1,286.33 ms` | Max: **`1,288.48 ms`** | Avg: **`930.18 ms`**

## Reproducing This Report

```bash
npm run build
(cd apps/dashboard && npm run build)
node scripts/load/t31-ops09-load.mjs \
  --duration-sec 600 \
  --users 50 \
  --rps 20 \
  --runners 200 \
  --terminals 20 \
  --streams 100 \
  --json-out /tmp/t31-ops09-10m-chart-pools-report.json
```
