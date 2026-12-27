# Security dynamic pass (regulated refusals)

## Process-level suite (fast)

`regulated-refusals.e2e.test.ts` exercises process-level gates without spawning
the HTTP server or a Kubernetes cluster:

| #   | Refusal                                                         | Mechanism                                            |
| --- | --------------------------------------------------------------- | ---------------------------------------------------- |
| 1   | `CLAWQL_WORM_ENABLED=0` refuses boot                            | `ensureProcessWormHostBootedEffect`                  |
| 2   | MCP `resume` approve fails (decline-only)                       | `resumeClawqlExecutionEffect` channel=`mcp`          |
| 3   | `noAuth` refused (loopback and non-loopback)                    | `assertMcpHttpAuthBindPolicyEffect`                  |
| 4a  | `CLAWQL_HTTP_GRAPHQL=1` refused                                 | `assertHttpGraphqlAllowedEffect`                     |
| 4b  | Webhook without shared token → 503                              | `checkWebhookToken`                                  |
| 4c  | Inference remote model refused after regulated profile defaults | `applyRegulatedProfileEnvEffect` + local-only assert |

```bash
npm run test:regulated-refusals
```

## Wire-level suite (D1)

`regulated-wire.e2e.test.ts` spawns `dist/server-http.js` under
`CLAWQL_TIER=regulated` with real S3 Object Lock and drives every refusal over
HTTP. Harness: `regulated-wire-harness.ts` (spawn, OIDC mint via `jose` + PEM
path, request sink, bucket helpers).

| #    | Trigger                                  | Expected                                 | Must not happen                        |
| ---- | ---------------------------------------- | ---------------------------------------- | -------------------------------------- |
| 1    | `CLAWQL_WORM_ENABLED=0`                  | Non-zero exit; stderr WORM disabled      | Port never opens                       |
| 1b   | `CLAWQL_SOURCES_ALLOW_HTTP=1`            | Non-zero exit; stderr SOURCES_ALLOW_HTTP | Port never opens                       |
| 2    | Bucket without Object Lock               | Boot refused by Object Lock verification | Port never opens                       |
| 3    | `noAuth` + allow-unauthenticated         | Non-zero exit; stderr noAuth             | Port never opens                       |
| 4    | `CLAWQL_HTTP_GRAPHQL=1`                  | Non-zero exit                            | Port never opens                       |
| 5–7b | MCP JWT / resume approve+decline         | 401 / decline-only / decline succeeds    | No tool run / still pending / declined |
| 8    | Operator channel via `clawql resume` CLI | Regulated console-only refuse            | Still pending                          |
| 9    | Webhook no/wrong token                   | 503 / 401                                | Handler side effects absent            |
| 10   | Inference `openai/gpt-4o`                | Local-only refuse                        | Inference sink empty                   |
| 11   | `sources_propose` HTTPS SSRF targets     | SSRF guard refuse                        | Sink empty                             |
| 12   | `GET /chain/verify`                      | Chain verifies                           | —                                      |
| 13   | Concurrent x402 same proof               | One allow; second settle already-settled | —                                      |

**SSRF hostname→loopback (F4):** `assertSafeSourceFetchUrlResolved` uses a hard-coded
`dns/promises.lookup` with no injectable resolver today, so the suite cannot force a
hostname that resolves to loopback without changing system DNS. Literal
`https://127.0.0.1` / link-local IPs cover the IP path; hostname rebinding remains a
documented gap until the egress module accepts an injected lookup.

```bash
npm run build
# LocalStack or MinIO with Object Lock:
export CLAWQL_WORM_S3_ENDPOINT=http://127.0.0.1:4566   # or :9000 for MinIO
export CLAWQL_WORM_S3_ACCESS_KEY_ID=test
export CLAWQL_WORM_S3_SECRET_ACCESS_KEY=test
npm run test:regulated-wire
```

**Object Lock backend:** CI uses digest-pinned LocalStack (`localstack/localstack:4.3.0@sha256:…`)
because anonymous MinIO pulls fail on GHA (same as `ci.yml`). Prefer MinIO locally
via `packages/clawql-audit/docker-compose.minio-object-lock.yml` when pullable.

OIDC uses `CLAWQL_AUTH_OIDC_PUBLIC_KEY_PEM_PATH` (static key) so the suite does
not need a loopback JWKS URL under regulated.

Workflow: `.github/workflows/regulated-refusals.yml` (path-filtered) runs both
jobs.

## Kind jobs (D2 / D3 / D5)

- **D2/D5 (PR):** `regulated-kind.yml` → `test-regulated-kind.sh` with
  `CLAWQL_REGULATED_KIND_MODE=partial` (local unsigned image, Cosign off).
  Summary prints **regulated-kind OK** when K1–K7, K2 (missing Secret),
  K4-neg (MCP-netns ephemeral probes), and in-cluster wire rows
  5/6/7/7b/8/9/11/12 all pass.
- **D3/D5 (nightly / dispatch):** `regulated-kind-signed.yml` → same driver with
  `MODE=signed` (published GHCR `:nightly`, Kyverno Cosign on, N1–N5).
  Summary prints **SIGNED OK**. N3/N4 require a positive control (same pod
  shape admitted under the real subject) and match verifyImages vs
  webhook-unreachable denials specifically. N1 `cosign verify` defaults to
  the same `REAL_SUBJECT` pin as Kyverno (`docker-publish.yml`).
  Before K2, signed mode prints `org.opencontainers.image.revision` / `Created`
  and fails early if the revision does not contain fail-fast
  `CLAWQL_SIGNED_MIN_IMAGE_SHA` (default `2cad86add…`) or the image is older
  than `CLAWQL_SIGNED_MAX_IMAGE_AGE_HOURS` (default 26) behind the newest image-content commit. K2 reads previous +
  current logs (no `--tail`) and waits for at least one container restart
  before judging a missing credential line.
  **Fault-removal oracle:** `workflow_dispatch` with `run_fault_oracle=true`
  runs N2/N3/N4 arms in parallel (`fail-fast: false`). Each arm undoes one
  deliberate fault and must fail at exactly that check; the arm is green only
  when the driver exits non-zero with an `N2|N3|N4 FAIL:` line. Cite the one
  dispatch run ID (three job arms) when closing D3.

**D5 remote wire:** `CLAWQL_WIRE_TARGET=remote` against the ClusterIP Service.
Spawn-only rows (1/1b/2/3/4), inference row 10, and x402 row 13 are skipped
**by design** (reasons in the Job log). Regulated values keep
`inference.enabled: false`, so row 10 stays process-level. JWKS is minted
per run (EC P-256); empty JWKS would make every token a vacuous 401.
K4 negatives use `kubectl debug` ephemeral curl on the MCP pod (digest-pinned
`curlimages/curl`). Public egress is `networkPolicy.defaultDeny.publicEgressCidrs`
(TCP 443 only); K4 asserts `1.1.1.1:443` is blocked when that address is not listed.

Kata stays disabled on kind — not runtime-isolation evidence.

## D6 — surfaces D1 does not touch

Spec:
[`docs/security/dynamic-pass-d6-wire-surfaces.md`](../../docs/security/dynamic-pass-d6-wire-surfaces.md).

**D6a (gRPC G0–G5):** `regulated-grpc-wire.e2e.test.ts` — same LocalStack +
`dist/server-http.js` harness as D1, with `ENABLE_GRPC=1` and the package TLS
fixtures (`packages/mcp-grpc-transport/test-fixtures/tls`). CI:
`npm run test:regulated-grpc-wire` in `regulated-refusals.yml`.

**D6b (dashboard DB1–DB10 + desktop DT1–DT6):** Vitest wire suites under
`apps/dashboard` (`*.wire.test.ts`) — loopback Supabase stub, route handlers,
desktop Host/token via middleware + `api/local/providers` (Y1). Run:
`npm run test:d6b-wire --prefix apps/dashboard` (CI job `D6b dashboard/desktop wire`).
DB8 uses an in-process ES256 software authenticator; DB10 is bad-signature (Y2).
X1 (stable `tla2tools` v1.7.4 pin) shipped with #1585.

**D3 close-out:** three consecutive **scheduled** greens of
`regulated-kind-signed.yml` (first: run `46165711946` on 2026-11-28). Manual
dispatch and the fault-removal oracle do not count toward that streak.

## C15 — no product telemetry (default profile, packet layer)

`no-telemetry-wire.e2e.test.ts` boots `dist/server-http.js` under the **default**
profile inside `c15-netns-enter.sh` (prefers `unshare --user --map-root-user
--mount --net`; falls back to `sudo unshare --mount --net` when AppArmor denies
`uid_map`). Loopback carries the MCP session and recording sink. A TUN
(`c15tun`) holds the **default route**; `tcpdump` on that interface records
every SYN or UDP packet leaving the namespace (Z1). Dummy interfaces are
unavailable on many runners; TUN is the packet-layer equivalent.

Fault proofs (Z2/AA1) set `CLAWQL_C15_FAULT_INJECT` to `server-fetch`, `worker`,
`curl`, or `udp` via harness preload `c15-fault-preload.mjs` (`--import` /
Bun `--preload`) — **not** product `src/`. Each must produce non-canary leaving
packets. Every run sends harness canary UDP to `10.255.255.253` **before** the
server and **after** the idle window, and requires `canaryCount >= 2` (AA3 +
end-of-idle follow-up). The session idles ≥90s and drives `search` / `execute`
/ `audit` (Z3/Z4). Bun is required in CI (`oven-sh/setup-bun`, pinned). Limit:
repo-build Node/Bun; production image join is still to come.

```bash
sudo apt-get install -y iproute2 tcpdump
npm run build
npm run test:no-telemetry-wire
```

## E4 — Cloud Agent Chat privacy suite (release gate)

`scripts/security/agent-chat-privacy/` turns the Agent Chat never-build list into
a hard gate: binary/string scan, decoy credential HOME + inventory path probe
(fs-audit; strace when present), optional netns smoke. Full multi-agent packet
capture remains phased. `git-release-tag.sh` refuses to tag while red. Results:
`docs/release/agent-chat-privacy-suite-results.md`.

```bash
npm run build -w clawql-agents   # dist is a scan target
npm run test:agent-chat-privacy
```

Workflow: `.github/workflows/agent-chat-privacy.yml` (path-filtered).

## C17 — vault credentials never shown to the agent

`secret-echo-wire.e2e.test.ts` mints a canary token into
`$CLAWQL_HOME/vault/providers.json`, boots `dist/server-http.js` inside the
same `c15-netns-enter.sh` harness (TUN + start/end canaries), and drives
`search` / `execute` / `execute` error / `read_around` / `audit` against an
echo sink that reflects the injected `Authorization` header. Clean runs must
see gateway injection and zero secret bytes in tool results, stderr/stdout, or
WORM. The fault proof loads `c17-fault-preload.mjs` (`disable-secret-scrub` →
`CLAWQL_DISABLE_SECRET_SCRUB=1`) and must turn red (secret visible on execute
surfaces). Product scrub lives in `clawql-api` (`secret-value-scrub`) and
`mcp-tool-wrap` / `mcp-tool-audit` — not in the harness.

```bash
sudo apt-get install -y iproute2 tcpdump
npm run build
npm run test:secret-echo-wire
```

Workflow: `.github/workflows/secret-echo-wire.yml` (path-filtered).

## C18/C19 — taint labeling and agents can't rewrite the rules

`taint-policy-wire.e2e.test.ts` boots `dist/server-http.js` (no netns), plants
hostile content via `execute` against an `untrusted-web`-labeled OpenAPI sink,
then asserts:

- **C18:** `memory_ingest` is blocked with `untrusted_read_taint` / session
  labels that include `source:untrusted-web`; the vault note is not written.
- **C19:** mutating `execute` (`c18HostileMutate`) parks under risk enforce
  (`mandate_required`); `Inference/policy.yaml` hash unchanged; MCP `resume`
  approve is decline-only and the mandate stays open. (Default ATR is
  execute/search/memory — park uses execute, not sandbox_exec.)

Fault proof: `c18-fault-preload.mjs` (`disable-session-ifc` →
`CLAWQL_ENABLE_SESSION_IFC=0`) must allow the tainted ingest (turns red).

```bash
npm run build
npm run test:taint-policy-wire
```

Workflow: `.github/workflows/taint-policy-wire.yml` (path-filtered).

## Evidence wording

These jobs are **test evidence** for the regulated profile, not certification
(no FedRAMP-ready / HIPAA-certified language). Prefer **at most once**, never
exactly once.
