# Cloud Agent Chat — console ↔ runner session protocol

Track **D1**. One typed event stream the console speaks to a runner. The schema is defined once in `clawql-agents` and generated for both sides so they cannot drift.

This is **not** Agent Client Protocol (ACP). ACP is runner ↔ coding agent ([ADR 0017](../adr/0017-agent-client-protocol-first-adapters.md)). This envelope is **console ↔ runner**, so the console stays a view and never rebuilds process supervision, worktrees, or terminals ([never-build](../release/cloud-agent-chat-never-build.md), [next tracks](../release/cloud-agent-chat-next-tracks.md)).

## Source of truth

| Artifact                                                                           | Role                                      |
| ---------------------------------------------------------------------------------- | ----------------------------------------- |
| `packages/clawql-agents/src/console-runner/session-protocol.ts`                    | Effect Schema (canonical)                 |
| `packages/clawql-agents/schemas/console-runner-session.protocol.v1.json`           | Generated draft-2020-12 JSON Schema       |
| `packages/clawql-agents/src/console-runner/conformance.ts`                         | Shared fixtures                           |
| Dashboard `apps/dashboard/src/lib/managed/live/agent-chat-runner-protocol.test.ts` | Console-side conformance (imports schema) |

Regenerate the JSON Schema after editing the Effect Schema:

```bash
cd packages/clawql-agents && npm run generate:console-runner-schema
```

A unit test fails if the checked-in JSON Schema drifts from `Schema.toJsonSchemaDocument`.

## Version

`protocolVersion: 1`. Envelopes with any other version fail closed at decode.

## Envelope

Every message is an envelope:

| Field             | Type                                       | Notes                 |
| ----------------- | ------------------------------------------ | --------------------- |
| `protocolVersion` | `1`                                        | Required              |
| `direction`       | `console_to_runner` \| `runner_to_console` | Discriminator         |
| `sessionId`       | string                                     | Journal session id    |
| `seq`             | number                                     | Monotonic per session |
| `at`              | ISO-8601 string                            | Event time            |
| `event`           | union by `type`                            | Payload               |

## Console → runner (`direction: console_to_runner`)

| `event.type`        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.start`     | Open a thread on a workspace. `workspaceRoot` is the absolute path the console resolved after materializing the repository. The runner derives the same path from the credential and refuses a mismatch. Optional `repository` `{ fullName, cloneUrl, ref }` (ADR 0021), `modelSecretRefs` (ADR 0022), `mcpServers` for per-turn ClawQL and customer MCP inject, and `additionalDirectories` for admin-recorded skill paths |
| `session.prompt`    | Operator text (optional `queued`)                                                                                                                                                                                                                                                                                                                                                                                           |
| `session.cancel`    | Cancel in-flight work                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.close`     | End the session                                                                                                                                                                                                                                                                                                                                                                                                             |
| `session.attach`    | Reconnect; `lastSeq` for catch-up                                                                                                                                                                                                                                                                                                                                                                                           |
| `permission.decide` | Resolve a parked permission (digest + proof)                                                                                                                                                                                                                                                                                                                                                                                |

## Runner → console (`direction: runner_to_console`)

| `event.type`         | Purpose                                     |
| -------------------- | ------------------------------------------- |
| `session.started`    | Host label, workspace, `runnerKind`         |
| `session.status`     | `working` \| `waiting_approval` \| …        |
| `activity.append`    | Work-log row (policy / taint / WORM / ckpt) |
| `message.append`     | Chat message                                |
| `change.upsert`      | Diff pane entry                             |
| `permission.request` | Park for approval                           |
| `session.error`      | Fail-closed error (`retryable` flag)        |
| `session.heartbeat`  | Keepalive / `seqAck`                        |

`runnerKind` is `remote` when a runner owns the process, or `local_fallback` when the console falls back to a local CLI (Track D2 labels this in the UI).

The reference host is `createConsoleRunnerServer` in `clawql-agents`. It serves `GET /health` and `POST /v1/session`, keeps ACP children across `session.attach`, and accepts `mcpServers` on `session.start`. The same host also serves the ADR 0024 browser on `POST /v1/browser` and `GET /v1/browser/frame`, and managed dev servers on `POST /v1/dev-server`. Those routes use the same runner secret and session credential as `/v1/session`. Chromium starts with a fresh profile. If Chromium cannot start, the runner returns that the browser is unavailable. The console posts `session.cancel` on stop, `permission.decide` on approve/reject, and `session.close` on delete when the session is remote. Point the console at it with `CLAWQL_AGENT_CHAT_RUNNER_URL`. When that variable is unset, the console starts the same host on loopback and uses it only after the health probe succeeds. A console restart still kills `local_fallback` ACP children. A detached runner process can outlive the console; say a turn survived restart only when that runner is actually reachable.

### Auth and trust boundary

`GET /health` is unauthenticated and returns only `{ ok, hostLabel }`. It does not list sessions.

Every `POST /v1/session` is authenticated **before** the envelope is parsed:

- `Authorization: Bearer <CLAWQL_AGENT_CHAT_RUNNER_TOKEN>` — shared console↔runner secret. Missing or wrong secret returns 401.
- `X-ClawQL-Runner-Credential` — console-minted JWT with `tokenUse: "agent-chat-runner"`, bound to `orgId` and `sessionId`. The runner verifies it with the same MCP OAuth signing material used for turn tokens. The credential `sessionId` must match the envelope. `session.start` also carries `orgId`, and later attach/cancel/prompt/decide/close must present a credential for that same org.

A turn token (`tokenUse: "agent-chat-turn"`) is not a runner credential, and a runner credential is refused as a gateway MCP bearer. `session.start` may still carry the turn token inside `mcpServers`; that body is accepted only after both checks above.

The reference host binds `127.0.0.1` unless `CLAWQL_AGENT_CHAT_RUNNER_BIND` says otherwise. A non-loopback bind is refused when the runner secret is unset. Loopback alone is not authentication.

### `session.start` model secret refs (ADR 0022)

Optional `modelSecretRefs: { envKey, ref }[]` carries **opaque** handles only:

| `ref` shape                                | Meaning                                           |
| ------------------------------------------ | ------------------------------------------------- |
| `clawql:org-vault:<orgId>:<vaultProperty>` | Resolve from the org provider vault / Connections |
| `clawql:host-env:<ENV_KEY>`                | Runner may use its own host env for that key      |

Never put raw API key values on the wire. `local_fallback` injects values in-process and does not use this field.

## Track D2 — prefer runner, label fallback

| Concern  | Behavior                                                                                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Probe    | `CLAWQL_AGENT_CHAT_RUNNER_URL` + `GET {url}/health`. Disabled with `CLAWQL_AGENT_CHAT_RUNNER_DISABLED=1`.                                                                                                      |
| Prefer   | When the probe succeeds, the console posts `session.start` / `session.prompt` to `{url}/v1/session` and applies `runner_to_console` envelopes. It does **not** spawn a local ACP CLI on that path.             |
| Fallback | When the probe fails or no URL is set, the console keeps the existing local CLI / local-model path and sets `runnerKind: local_fallback` with `hostLabel` (override via `CLAWQL_AGENT_CHAT_LOCAL_HOST_LABEL`). |
| UI       | Thread header shows `data-testid="agent-chat-host"` (`Runner · …` or `Local fallback · …`).                                                                                                                    |

Journal fields: `runnerKind`, `hostLabel` on each session ([journal schema](./cloud-agent-chat-journal-schema.md)).

## Conformance

Both packages run the same fixtures:

1. Encode → JSON → decode must preserve the envelope.
2. Wrong `protocolVersion` and unknown `event.type` must reject.

External runner repositories pin `clawql-agents/schemas/console-runner-session.protocol.v1.json` (or the npm export `clawql-agents/schemas/console-runner-session.protocol.v1.json`) and run an equivalent decode suite against those fixtures.

## Done when (Track D1)

- Console compiles against the generated types / schema.
- Conformance suite green in `clawql-agents` and in the dashboard.
