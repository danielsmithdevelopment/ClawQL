# ChatGPT live pass — RC prep (8.0.0)

**Blocking gate:** [`docs/specs/mcp/mcp-events-chatgpt-checklist.md`](../specs/mcp/mcp-events-chatgpt-checklist.md)  
**Release checklist gate:** [`v8.0.0-checklist.md`](./v8.0.0-checklist.md) § Blocking gate — MCP Events ChatGPT live pass

**Rule:** Protocol/unit tests and the agentable smoke below are **not** a substitute. Agents can prep digests, env, harnesses, and checklists; a **Human** must complete ChatGPT plugin connection, real deliveries, WORM evidence columns, and sign-off on the **signed** digest that will become `v8.0.0`.

---

## Agent vs Human (honesty)

| Who   | Can do                                                                                                                                                               | Cannot do                                                                                        |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Agent | Run protocol smoke / producer harnesses; assert seven-event catalog; draft digest pin commands; fill prep tables with Git SHA / local image ids; link evidence paths | Connect ChatGPT Apps / MCP plugin to ClawQL; receive ChatGPT webhooks; claim live Delivery ticks |
| Human | Deploy digest-pinned RC; connect ChatGPT; trigger all seven events + negatives; fill Event ID + WORM columns; Cosign verify; sign off PASS                           | Skip protocol smoke (agents should already have green CI)                                        |

**Agents must not** tick Delivery / sign-off, or claim ChatGPT delivery from local echo receivers / vitest.

---

## Operator checklist (concrete)

Work top-to-bottom. Tick only what you verified.

### 0. Full behavioral matrix (before the RC digest)

Dispatch **Behavioral matrix before release candidate** on `main`
(`.github/workflows/behavioral-matrix-rc.yml`). Read the pass/fail diff against
the saved baseline in that run's Actions summary before pinning the RC digest.

### 1. Pin the RC digest (required before ChatGPT attach)

```bash
git checkout main && git pull origin main
SHA=$(git rev-parse HEAD)
echo "RC git SHA: $SHA"

# Prefer the signed publish artifact — not a local docker build id.
# After Docker publish + Cosign for this SHA (or an RC tag that will become v8.0.0):
crane digest ghcr.io/danielsmithdevelopment/clawql-mcp:<rc-tag-or-sha>
# → paste sha256:… into checklist §0 Image digest

cosign verify ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:<digest> …
```

Deploy / point ChatGPT at **`ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:…` only** (pod/spec must show digest, not a floating tag alone).

| Field                                          | Value (fill)                                         |
| ---------------------------------------------- | ---------------------------------------------------- |
| Git commit SHA                                 |                                                      |
| Local image tag (optional smoke only)          | `clawql-mcp:rc-8.0.0`                                |
| Local manifest list Id (**not** release)       |                                                      |
| **GHCR digest → checklist §0**                 | `ghcr.io/danielsmithdevelopment/clawql-mcp@sha256:…` |
| Cosign verified                                | [ ]                                                  |
| Confirmed: this digest will be tagged `v8.0.0` | [ ]                                                  |

**Important:** A local `docker build` digest is **not** the release digest. Checklist §0 requires the **signed OCI image**.

Optional local build (agent/dev smoke of the same bits — still not a live pass):

```bash
docker build -f docker/Dockerfile --target runtime \
  -t "ghcr.io/danielsmithdevelopment/clawql-mcp:rc-8.0.0-${SHA}" \
  -t clawql-mcp:rc-8.0.0 .
```

### 2. Env vars for the live-pass host

Leave MCP Events **on** (default). Set producers + WORM + enterprise allowlist as needed:

| Env                                                                         | Role for live pass                                                                                               |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `CLAWQL_ENABLE_MCP_EVENTS`                                                  | Must **not** be `0` (default on)                                                                                 |
| `CLAWQL_ENABLE_SCHEDULE=1`                                                  | `schedule.completed`, `schedule.paused`, `stream.changed` producers                                              |
| `CLAWQL_ENABLE_NOTIFY=1` + Slack auth                                       | `notification.sent`                                                                                              |
| Documents / IDP stack not disabled                                          | `document.processed` (`CLAWQL_ENABLE_DOCUMENTS` default on; pipeline as you use today)                           |
| Inference / virtual-key budget path                                         | `budget.exhausted`                                                                                               |
| Policy / ATR / hook block path                                              | `hook.blocked`                                                                                                   |
| `CLAWQL_SCHEDULE_PROJECTION_KEY` or `CLAWQL_SECRET_SCHEDULE_PROJECTION_KEY` | Required production-like for `stream.changed` projections                                                        |
| `CLAWQL_SCHEDULE_AUTH_FAILURE_THRESHOLD`                                    | Optional (default `3`) for `schedule.paused`                                                                     |
| `CLAWQL_MCP_EVENTS_CALLBACK_ALLOWLIST`                                      | Enterprise: include ChatGPT receiver hosts (e.g. `*.oaiusercontent.com`)                                         |
| WORM sink / host dual-write                                                 | So `mcp_events.delivery` / `mcp_events.subscribe` land in the durable trail (`$CLAWQL_HOME/worm` default sqlite) |

Dev-only (never for the signed RC live pass): `CLAWQL_MCP_EVENTS_ALLOW_LOCALHOST=1`, `CLAWQL_MCP_EVENTS_OPEN_ACCESS=1`.

Spec detail: [`mcp-events-v0.1.md`](../specs/mcp/mcp-events-v0.1.md) §4b–7.

### 3. Seven events (must each get real ChatGPT delivery)

Exact public catalog (and **only** these):

1. `stream.changed` — positive watched-field + **volatile-only negative** (no delivery)
2. `document.processed`
3. `hook.blocked`
4. `budget.exhausted`
5. `schedule.completed`
6. `schedule.paused` — auth pause → Reconnect sources
7. `notification.sent`

No `mandate.completed` / `clawql.notification`. Rows, triggers, and negatives: checklist §A–E.

### 4. Where to record WORM evidence

For every Delivery (and required negative) on [`mcp-events-chatgpt-checklist.md`](../specs/mcp/mcp-events-chatgpt-checklist.md) §B:

| Evidence                         | Where                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Event ID**                     | MCP Events `eventId` (= Standard Webhooks `webhook-id` header). Same id across retries. Paste into §B **Event ID**.                                                            |
| **WORM (`mcp_events.delivery`)** | Durable trail entry type `mcp_events.delivery` whose payload includes that `eventId`. Record `worm_ref` / entry hash / Merkle leaf id as your store exposes it in §B **WORM**. |
| **Subscribe**                    | Type `mcp_events.subscribe` once challenge succeeds (§B shared row).                                                                                                           |
| **Negatives**                    | Event ID = `none (expected)` + time window / query proving **no** matching `mcp_events.delivery`.                                                                              |

How operators typically pull evidence:

- MCP Core **`audit`** tool — agent **view** over WORM (list; filter by type / time). Note: `audit.clear` clears only the view, not the trail.
- HTTP audit door / sqlite under `$CLAWQL_HOME/worm` — filter `type=mcp_events.delivery` (and `mcp_events.subscribe`).
- Optional evidence index table at checklist sign-off (event name, eventId, worm_ref, UTC, ChatGPT chat id).

Missing WORM for a delivery → tick incomplete; fix sink and re-run that event.

### 5. Pass / fail criteria

**PASS** (all required):

1. §0 digest filled; Cosign verified; live env runs **only** that digest.
2. `events/list` returns exactly the seven names above.
3. Every §B row: Trigger + Delivery (or documented negative) with **Event ID + WORM** filled.
4. §C `stream.changed` positive + volatile-only negative evidenced.
5. §D `schedule.paused` + reconnect path evidenced.
6. §E filter / unsubscribe / allowlist checks done.
7. Sign-off: operator name, UTC, commit SHA, **image digest**, Result = **PASS**.
8. After tag: published `v8.0.0` image digest **equals** checklist §0.

**FAIL** (any one is enough to block tag):

- Live pass on local/dev/`latest`/wrong digest
- Any of the seven missing a real ChatGPT delivery (except required negatives)
- Delivery ticked without Event ID + WORM
- Protocol-only green without ChatGPT
- Sign-off without Cosign / digest match

---

## Protocol smoke (CI / agent — not a substitute)

Existing harnesses (prefer these; do not invent duplicate producer tests):

| Harness                                        | What it proves                                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `npm run test -w clawql-mcp-events`            | Wire format, challenge/SSRF/allowlist, **all seven producers → signed local webhook** (`producers.test.ts`) |
| Schedule change-detect tests below             | `stream.changed` projection precision / volatile immunity (not ChatGPT)                                     |
| `scripts/release/smoke-mcp-events-protocol.sh` | Thin wrapper: catalog assert + same tests; loud **not a substitute** banner                                 |

```bash
# Preferred one-shot (agentable):
bash scripts/release/smoke-mcp-events-protocol.sh

# Or the raw commands the checklist cites:
npm run test -w clawql-mcp-events
npm run test -w clawql-automation -- \
  src/schedule/schedule-change-detect.test.ts \
  src/schedule/change-detect.test.ts \
  src/schedule/schedule.test.ts \
  src/schedule/projection-store.test.ts
```

Optional: if a Streamable HTTP MCP is already up, the smoke script accepts `CLAWQL_MCP_EVENTS_SMOKE_URL` to `POST` `events/list` and assert the seven names — still **not** ChatGPT delivery.

---

## Operator sequence (after digest is known)

1. Deploy ChatGPT plugin against digest-pinned RC (`@sha256:…` only).
2. Complete every row in the live checklist (seven events + negatives + evidence columns).
3. Sign off with name, UTC, commit SHA, **image digest**, PASS.
4. Tag `v8.0.0` only when digest matches; after tag, confirm published digest equals checklist.

## Not done by the agent (Human-only remainder)

- ChatGPT Apps / plugin connection and webhook receiver registration
- Real ChatGPT deliveries for all seven events (+ negatives)
- Production WORM `mcp_events.delivery` evidence capture into checklist columns
- Cosign verify on GHCR + checklist §0
- Checklist sign-off and post-tag digest equality
