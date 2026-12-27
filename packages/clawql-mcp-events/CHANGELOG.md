# Changelog

## Unreleased

- Rename public event names before lock-in: `mandate.completed` → `schedule.completed`, `clawql.notification` → `notification.sent`.
- Advertise + wire `stream.changed` via schedule **projection-based** change detection (`watch_fields`, canonicalize, conditional GET / 304, capped `diff`, 429/`Retry-After` backoff).
- Projection snapshots: screen + gateway redact + AES-256-GCM at rest; delete on schedule delete / `stream.changed` unsubscribe.
- Per-subscription coalesce interval merges busy-feed diffs instead of dropping under the delivery cap.
- Consecutive upstream `401`/`403` pauses auto-polls, emits **`schedule.paused`**, and surfaces via console + MCP `audit` (Evidence). ClawQL console: `schedule` `list` + `paused_only` + operation **`reconnect`** (Reconnect sources).
- Production projection keys: require `CLAWQL_SCHEDULE_PROJECTION_KEY` / `CLAWQL_SECRET_SCHEDULE_PROJECTION_KEY` (env/Vault); fail-closed — never file-beside-DB in production.
- ChatGPT live pass is a **blocking** v8.0.0 release gate (`docs/release/v8.0.0-checklist.md`); checklist requires the **signed RC image digest**, real trigger + delivery for all seven events (`stream.changed` precision/negative, `schedule.paused` + Reconnect sources), and **eventId + WORM** evidence per delivery.
- Drop vapor / wire live producers; enterprise allowlist, PII redact, caps.
- HTTP `/events` door into this package (catalog, subscriptions, SSE CloudEvents, inbound GitHub/Stripe/Figma). Same store as MCP JSON-RPC; redact before stream/NATS publish; `Nats-Msg-Id` = event id.
- Inbound webhooks label `source: inbound:{provider}` + `untrusted: true` and **opt-in only** via `arguments.source` — existing `stream.changed` projection subscribers never receive GitHub/Stripe/Figma by default.
- Managed multi-replica: `EventStreamPublisher` → JetStream is required (`CLAWQL_EVENTS_REQUIRE_JETSTREAM` / managed surface); webhook workers use queue group `clawql-events-webhook`.
- Webhook deliveries carry their own random `webhook-id` (`msg_…`), kept across retries, instead of the `eventId`. A receiver with two matching subscriptions no longer drops the second as a duplicate.

## 0.1.0

First public release — MCP Events for ClawQL 8.0.0.

- `events/list`, `events/subscribe`, `events/unsubscribe` (webhook delivery)
- Standard Webhooks signing + callback challenge verification
- SSRF-hardened HTTPS callbacks (no redirects, private addresses blocked)
- Durable JSON subscription store; deterministic subscription IDs
- Live catalog: `stream.changed`, `document.processed`, `hook.blocked`, `budget.exhausted`, `schedule.completed`, `schedule.paused`, `notification.sent`
- Access recheck, payload screening, feedback-loop detection hooks
- Effect `McpEventsService` Tag + Layer
