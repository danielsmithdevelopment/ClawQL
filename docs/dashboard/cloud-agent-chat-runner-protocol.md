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

| `event.type`        | Purpose                                      |
| ------------------- | -------------------------------------------- |
| `session.start`     | Open a thread on a workspace                 |
| `session.prompt`    | Operator text (optional `queued`)            |
| `session.cancel`    | Cancel in-flight work                        |
| `session.close`     | End the session                              |
| `session.attach`    | Reconnect; `lastSeq` for catch-up            |
| `permission.decide` | Resolve a parked permission (digest + proof) |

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

## Conformance

Both packages run the same fixtures:

1. Encode → JSON → decode must preserve the envelope.
2. Wrong `protocolVersion` and unknown `event.type` must reject.

External runner repositories pin `clawql-agents/schemas/console-runner-session.protocol.v1.json` (or the npm export `clawql-agents/schemas/console-runner-session.protocol.v1.json`) and run an equivalent decode suite against those fixtures.

## Done when (Track D1)

- Console compiles against the generated types / schema.
- Conformance suite green in `clawql-agents` and in the dashboard.
