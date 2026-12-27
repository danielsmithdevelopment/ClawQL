# T31 Step 7 — OPS-09 Full 10-Minute Load Test Report

Real measured results from `scripts/load/t31-ops09-load.mjs` executed for a full **10-minute (600 s)** sustained soak against the built Next.js production console (`apps/dashboard`), built MCP HTTP gateway (`dist/http/mcp-http-server.js`), and live Postgres 16 (`postgres:16-alpine`).

## Test Run Metadata

| Field               | Value                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run Timestamp (UTC) | `2026-12-27T22:55:47.849Z` to `2026-12-27T23:06:20.101Z`                                                                                                           |
| Harness Command     | `node scripts/load/t31-ops09-load.mjs --duration-sec 600 --users 50 --rps 20 --runners 200 --terminals 20 --streams 100 --json-out /tmp/t31-ops09-10m-report.json` |
| Runtime             | Node.js `v22.24.0` on `linux/x64`                                                                                                                                  |
| Console Service     | Built Next.js 16.4.5 production server (`apps/dashboard`, hosted multi-tenant mode with `CLAWQL_METRICS_TOKEN`)                                                    |
| Gateway Service     | Built `clawql-mcp-http` (`dist/http/mcp-http-server.js`, API key auth + authenticated `/metrics`)                                                                  |
| Backing Store       | Postgres 16 (`postgres:16-alpine`, `clawql_state` + append-only `clawql_audit_chain` with forced RLS)                                                              |

## Bottlenecks Found and Fixed Before This Run

The initial pre-optimization run revealed two severe production bottlenecks under 200 concurrent runners and 100 simultaneous SSE chat streams (68.8 s median / 84.5 s max runner poll exceeding the 40 s runner timeout, and 5.6 s avg / 8.4 s max first SSE output):

1. **Per-transaction Postgres catalog checks & small pool (`packages/clawql-core/src/utils/postgres-json-state.ts`):** `STATE_POOL_MAX` was hardcoded to `8` connections, and `withRoleTransaction` ran 3–5 uncached `pg_roles` / `pg_class` / `pg_has_role` system-catalog queries before every `BEGIN`. Raised default pool cap to `32` (configurable via `CLAWQL_STATE_PG_POOL_MAX`, clamped `4..100`) and cached login-role assertions per `(poolUrl, kind)` for 30 s (cleared on pool reset).
2. **Runner long-poll duplicate reads & 200-way `runners.json` CAS storm (`apps/dashboard/src/lib/managed/live/runners.ts`, `runner-channel.ts`):** `authenticateRunnerTokenEffect({ touch: false })` read `runners.json` and `org-credits.json` twice per check; `acknowledgeAndListRunnerCommandsWithStateEffect` read `commands.json` twice every 300 ms; and 200 runners finishing their 25 s long-poll simultaneously triggered 200 conflicting CAS writes to one `runners.json` row. Eliminated the duplicate reads, throttled in-loop re-auth to 2 s while bounding sleep to remaining deadline, and added 40 ms per-org write coalescing (`pendingRunnerTouchBatches`) so concurrent `lastSeenAt` touches commit in one atomic CAS write.
3. **SSE streaming connect duplicate reads (`apps/dashboard/src/app/api/managed/agent-chat/stream/route.ts`):** Reused the already-loaded authorized session for the initial snapshot instead of re-reading Postgres, and ran `expireRunnerCommandsForSessionEffect` (only when a turn is active) in parallel with `readAgentChatPartialEffect`.

## SLO Summary (Full 10-Minute Soak)

| Target (`OPS-09`)                                      | Hard SLA Threshold                                              | Measured Result                                                     | Status |
| ------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------- | ------ |
| Console latency (50 users @ 20 req/s, 10 min)          | p95 < 500 ms                                                    | **31.10 ms**                                                        | PASS   |
| Gateway overhead latency (50 users @ 20 req/s, 10 min) | p95 < 300 ms                                                    | **12.14 ms**                                                        | PASS   |
| HTTP error rate (Phase 1, 12,000 requests)             | < 0.5%                                                          | **0.000%** (0 / 12,000)                                             | PASS   |
| Audit parity & integrity                               | entries == calls made, hash chain verified                      | **6,000 == 6,000**, `chainVerified: true`                           | PASS   |
| Connected runners (Phase 2, 25 s long-poll)            | 200 / 200 connected, < 0.5% error, **max poll < 35 s**          | **200 / 200**, 0.000% errors, **p50 26.12 s / max 26.21 s**         | PASS   |
| Open terminals (Phase 3)                               | 20 / 20 open, < 0.5% error                                      | **20 / 20** (60 / 60 ops), 0.000% errors, **p95 474.44 ms**         | PASS   |
| Streaming chats (Phase 4, 100 simultaneous SSE)        | 100 / 100 active, < 0.5% error, **max first output < 2,000 ms** | **100 / 100**, 0.000% errors, **avg 1,337.15 ms / max 1,928.79 ms** | PASS   |

## Phase-by-Phase Measured Results

### Phase 1 — 50 Concurrent Users @ 20 req/s for 10 Minutes (600 s)

- Total requests: `12,000` in `599.96 s` (`20.00 req/s` achieved)
- Total errors: `0` (`0.000%`)
- Audit chain verification: `6,000` sealed rows in `clawql_audit_chain` matching `6,000` gateway calls made (`verifyHashChain` with `requireGenesis: true` passed)

| Surface                                            | Count | Min     | p50      | p95          | p99      | Max       | Avg      |
| -------------------------------------------------- | ----- | ------- | -------- | ------------ | -------- | --------- | -------- |
| Console (`/api/managed/agent-chat`, `/api/status`) | 6,000 | 2.44 ms | 13.38 ms | **31.10 ms** | 43.04 ms | 445.27 ms | 14.25 ms |
| Gateway (`/health` API key auth + audit seal)      | 6,000 | 3.15 ms | 5.28 ms  | **12.14 ms** | 21.17 ms | 67.45 ms  | 6.49 ms  |

### Phase 2 — 200 Connected Runners

- Verified `POST /api/runner/v1/hello` handshake followed by `200` simultaneous 25 s long-poll connections to `GET /api/runner/v1/commands`.
- Connected runners: **200 / 200** (`0` errors, `0.000%` error rate)
- Wall time: `26.34 s`
- Poll completion latency (includes the intentional 25,000 ms server long-poll hold; real runners time out at 40,000 ms, harness fails above 35,000 ms):
  - Min: `25,495.23 ms` | p50: **`26,119.67 ms`** | p95: **`26,208.92 ms`** | p99: `26,211.22 ms` | Max: **`26,211.36 ms`** | Avg: `26,063.84 ms`

### Phase 3 — 20 Open Terminals

- Concurrent active sessions: **20 / 20** (`60` authenticated `pty_status` operations against Postgres-backed `agent-chat-terminals`)
- Errors: `0` (`0.000%`)
- Wall time: `0.86 s`
- Latency: Min `21.98 ms` | p50 **`202.08 ms`** | p95 **`474.44 ms`** | p99 `805.70 ms` | Max `805.70 ms` | Avg `231.44 ms`

### Phase 4 — 100 Concurrent Streaming Chats (SSE)

- Concurrent `GET /api/managed/agent-chat/stream?sessionId=...` connections opened simultaneously: **100 / 100** delivered live `text/event-stream` frames and stayed open without drops.
- Errors: `0` (`0.000%`)
- Wall time: `2.23 s`
- First chat output latency (TTFE; harness fails if any stream exceeds 2,000 ms):
  - Min: `415.33 ms` | p50: **`1,427.56 ms`** | p95: **`1,853.93 ms`** | p99: `1,913.02 ms` | Max: **`1,928.79 ms`** | Avg: **`1,337.15 ms`**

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
  --json-out /tmp/t31-ops09-10m-report.json
```
