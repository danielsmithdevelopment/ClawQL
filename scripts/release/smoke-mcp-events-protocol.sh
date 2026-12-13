#!/usr/bin/env bash
# =============================================================================
# MCP Events protocol / catalog smoke — AGENTABLE PREP ONLY
#
# NOT a substitute for the ChatGPT live pass / RC gate.
# See: docs/specs/mcp/mcp-events-chatgpt-checklist.md
#      docs/release/chatgpt-live-pass-rc-prep.md
#
# This script validates local package wiring (catalog + existing vitest harnesses).
# It does NOT connect ChatGPT, deliver webhooks to OpenAI, or fill WORM evidence.
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

banner() {
  echo ""
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
  echo "!!  NOT A SUBSTITUTE FOR CHATGPT LIVE PASS / RC GATE                    !!"
  echo "!!  Human must still: connect ChatGPT plugin, deliver all 7 events,    !!"
  echo "!!  record Event ID + WORM (mcp_events.delivery), sign off on digest.  !!"
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
  echo ""
}

banner

echo "== assert BUILTIN_MCP_EVENT_CATALOG is exactly the seven public events =="
node --input-type=module <<'EOF'
import { BUILTIN_MCP_EVENT_CATALOG, DEFERRED_MCP_EVENT_CATALOG } from "clawql-mcp-events";

const expected = [
  "stream.changed",
  "document.processed",
  "hook.blocked",
  "budget.exhausted",
  "schedule.completed",
  "schedule.paused",
  "notification.sent",
];
const names = BUILTIN_MCP_EVENT_CATALOG.map((e) => e.name);
if (names.length !== expected.length) {
  console.error(`FAIL: catalog length ${names.length}, expected ${expected.length}`);
  process.exit(1);
}
for (const n of expected) {
  if (!names.includes(n)) {
    console.error(`FAIL: missing event ${n}; got ${names.join(", ")}`);
    process.exit(1);
  }
}
for (const n of names) {
  if (!expected.includes(n)) {
    console.error(`FAIL: unexpected event ${n}`);
    process.exit(1);
  }
}
if (names.includes("mandate.completed") || names.includes("clawql.notification")) {
  console.error("FAIL: retired event names must not appear");
  process.exit(1);
}
if (DEFERRED_MCP_EVENT_CATALOG.length !== 0) {
  console.error("FAIL: deferred catalog must be empty for 8.0.0");
  process.exit(1);
}
console.log("OK catalog:", names.join(", "));
EOF

echo "== clawql-mcp-events vitest (protocol + producers → local signed webhook) =="
echo "    harness: packages/clawql-mcp-events (producers.test.ts covers all seven)"
npm run test -w clawql-mcp-events

echo "== clawql-automation schedule change-detect / projection harness =="
echo "    harness: schedule-change-detect, change-detect, schedule, projection-store"
npm run test -w clawql-automation -- \
  src/schedule/schedule-change-detect.test.ts \
  src/schedule/change-detect.test.ts \
  src/schedule/schedule.test.ts \
  src/schedule/projection-store.test.ts

# Optional: events/list against an already-running MCP HTTP endpoint.
# Still not ChatGPT delivery — only catalog advertisement over the wire.
if [[ -n "${CLAWQL_MCP_EVENTS_SMOKE_URL:-}" ]]; then
  echo "== optional events/list against CLAWQL_MCP_EVENTS_SMOKE_URL =="
  echo "    (local/MCP wire check only — NOT ChatGPT delivery)"
  node --input-type=module <<'EOF'
const url = process.env.CLAWQL_MCP_EVENTS_SMOKE_URL;
const expected = [
  "stream.changed",
  "document.processed",
  "hook.blocked",
  "budget.exhausted",
  "schedule.completed",
  "schedule.paused",
  "notification.sent",
];
const res = await fetch(url, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(process.env.CLAWQL_MCP_EVENTS_SMOKE_AUTH
      ? { authorization: process.env.CLAWQL_MCP_EVENTS_SMOKE_AUTH }
      : {}),
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "events/list",
    params: {},
  }),
});
const text = await res.text();
if (!res.ok) {
  console.error("FAIL: HTTP", res.status, text.slice(0, 500));
  process.exit(1);
}
let body;
try {
  body = JSON.parse(text);
} catch {
  console.error("FAIL: non-JSON response", text.slice(0, 500));
  process.exit(1);
}
if (body.error) {
  console.error("FAIL: JSON-RPC error", JSON.stringify(body.error));
  process.exit(1);
}
const events = body.result?.events ?? [];
const names = (Array.isArray(events) ? events : []).map((e) =>
  typeof e === "string" ? e : e.name
);
for (const n of expected) {
  if (!names.includes(n)) {
    console.error(`FAIL: events/list missing ${n}; got ${names.join(", ")}`);
    process.exit(1);
  }
}
console.log("OK events/list:", names.join(", "));
EOF
else
  echo "== skip optional live events/list (set CLAWQL_MCP_EVENTS_SMOKE_URL to enable) =="
fi

banner
echo "OK: protocol / catalog smoke green."
echo "Next (Human-only): digest-pin RC → ChatGPT connect → checklist §B evidence → sign-off."
exit 0
