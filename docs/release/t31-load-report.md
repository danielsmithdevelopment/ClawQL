# T31 Step 7 — OPS-09 Load Test Report

Real measured results from `scripts/load/t31-ops09-load.mjs` executed against the built Next.js production console (`apps/dashboard`), built MCP HTTP gateway (`dist/http/mcp-http-server.js`), and live Postgres 16 (`postgres:16-alpine`).

## Test Run Metadata

| Field               | Value                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run Timestamp (UTC) | `2026-12-27T21:36:08.199Z` to `2026-12-27T21:38:49.452Z`                                                                                                      |
| Harness Command     | `node scripts/load/t31-ops09-load.mjs --duration-sec 60 --users 50 --rps 20 --runners 200 --terminals 20 --streams 100 --json-out /tmp/t31-ops09-report.json` |
| Runtime             | Node.js `v22.24.0` on `linux/x64`                                                                                                                             |
| Console Service     | Built Next.js 16.4.5 production server (`apps/dashboard`, managed multi-tenant mode)                                                                          |
| Gateway Service     | Built `clawql-mcp-http` (`dist/http/mcp-http-server.js`, API key auth + `/metrics`)                                                                           |
| Backing Store       | Postgres 16 (`postgres:16-alpine`, `clawql_state` + append-only `clawql_audit_chain` with forced RLS)                                                         |

> **Staging 10-minute soak note:** This local verification run used `--duration-sec 60` (1,200 paced requests at 20 req/s across 50 concurrent users) so it reproduces deterministically inside a local/CI runner. Run the full 10-minute soak on staging with `--duration-sec 600` (12,000 requests) using the identical harness before production launch.

## SLO Summary

| Target (`OPS-09`)                              | SLO Threshold                                  | Measured Result                          | Status |
| ---------------------------------------------- | ---------------------------------------------- | ---------------------------------------- | ------ |
| Console latency (50 users @ 20 req/s)          | p95 < 500 ms                                   | **96.03 ms**                             | PASS   |
| Gateway overhead latency (50 users @ 20 req/s) | p95 < 300 ms                                   | **34.12 ms**                             | PASS   |
| HTTP error rate (Phase 1)                      | < 0.5%                                         | **0.000%** (0 / 1,200)                   | PASS   |
| Audit parity & integrity                       | entries == calls made, hash chain verified     | **600 == 600**, `chainVerified: true`    | PASS   |
| Connected runners (Phase 2)                    | 200 concurrent connected runners, < 0.5% error | **200 / 200**, 0.000% errors             | PASS   |
| Open terminals (Phase 3)                       | 20 concurrent open terminals, < 0.5% error     | **20 / 20** (60 / 60 ops), 0.000% errors | PASS   |
| Streaming chats (Phase 4)                      | 100 concurrent SSE streams, < 0.5% error       | **100 / 100**, 0.000% errors             | PASS   |

## Phase-by-Phase Measured Results

### Phase 1 — 50 Concurrent Users @ 20 req/s (60 s Sustained)

- Total requests: `1,200` in `59.96 s` (`20.01 req/s` achieved)
- Total errors: `0` (`0.000%`)
- Audit chain verification: `600` sealed rows in `clawql_audit_chain` matching `600` gateway calls made (`verifyHashChain` with `requireGenesis: true` passed)

| Surface                                            | Count | Min     | p50      | p95          | p99       | Max         | Avg      |
| -------------------------------------------------- | ----- | ------- | -------- | ------------ | --------- | ----------- | -------- |
| Console (`/api/managed/agent-chat`, `/api/status`) | 600   | 3.11 ms | 38.87 ms | **96.03 ms** | 359.90 ms | 1,039.24 ms | 41.32 ms |
| Gateway (`/health` API key auth + audit seal)      | 600   | 7.23 ms | 12.07 ms | **34.12 ms** | 56.91 ms  | 161.50 ms   | 15.76 ms |

### Phase 2 — 200 Connected Runners

- Handshake verified via `POST /api/runner/v1/hello` followed by `200` simultaneous long-poll connections to `GET /api/runner/v1/commands`.
- Connected runners: **200 / 200** (`0` errors, `0.000%` error rate)
- Total phase wall time: `84.61 s`
- Long-poll completion latency (includes the intentional 25 s server long-poll hold when no command is queued):
  - Min: `27,287.88 ms` | p50: `68,755.11 ms` | p95: `84,178.58 ms` | p99: `84,444.35 ms` | Max: `84,515.17 ms`
- **Operational observation:** With all 200 idle runners long-polling simultaneously against a single console replica and default Postgres pool size, each runner completes with `0%` errors and `0` Postgres writes/sec (`two-server-ops-state.postgres.integration.test.ts` `(e-load)`), while read queries queue behind the default `pg` pool during synchronous thundering-herd connect bursts. In production, run at least 2 console replicas behind PgBouncer transaction pooling and stagger runner reconnect jitter.

### Phase 3 — 20 Open Terminals

- Concurrent active sessions: **20 / 20** (`60` authenticated `pty_status` operations against Postgres-backed `agent-chat-terminals`)
- Errors: `0` (`0.000%`)
- Wall time: `2.74 s`
- Latency: Min `62.76 ms` | p50 `677.32 ms` | p95 `1,477.75 ms` | p99 `2,604.35 ms` | Max `3,014.74 ms` | Avg `753.16 ms`

### Phase 4 — 100 Concurrent Streaming Chats (SSE)

- Concurrent `GET /api/managed/agent-chat/stream?sessionId=...` connections opened simultaneously: **100 / 100** delivered live `text/event-stream` frames and stayed open without drops.
- Errors: `0` (`0.000%`)
- Wall time: `8.71 s`
- Time-to-First-Event (TTFE) under simultaneous 100-connection burst:
  - Min: `1,059.47 ms` | p50: `6,080.44 ms` | p95: `8,189.85 ms` | p99: `8,338.73 ms` | Max: `8,381.98 ms` | Avg: `5,574.56 ms`

## Reproducing This Report

```bash
npm run build
(cd apps/dashboard && npm run build)
node scripts/load/t31-ops09-load.mjs \
  --duration-sec 60 \
  --users 50 \
  --rps 20 \
  --runners 200 \
  --terminals 20 \
  --streams 100 \
  --json-out /tmp/t31-ops09-report.json
```

For the full 10-minute staging soak (`OPS-09`), pass `--duration-sec 600`.
