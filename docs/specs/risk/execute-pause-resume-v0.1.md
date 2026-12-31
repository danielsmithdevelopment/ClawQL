---
status: shipping
title: "Execute pause and resume (v0.1)"
---

# Execute pause and resume (v0.1)

**Status:** `shipping` (lifecycle — see [docs/specs/README.md](../README.md))

Depends on [operation risk from the spec](./operation-risk-from-spec-v0.1.md). When `risk.policy === "mandate"`, `execute` **parks** the call instead of a bare refuse-and-retry.

## Flow

1. Agent calls `execute` with `operationId` + `args` (+ optional `fields`).
2. If policy is `allow` → run as today.
3. If policy is `block` → refuse (`status: "blocked"`); no park.
4. If policy is `mandate`:
   - Canonicalize `{ operationId, args, fields }` and SHA-256 → `argsHash`.
   - Persist a pending record under `$CLAWQL_HOME/pending-executions/` (default `~/.ClawQL/pending-executions/`).
   - WORM: `HUMAN_DECISION_REQUESTED`.
   - Return `status: "mandate_required"` with `executionId`, `argsHash`, `risk`, and how to approve (`clawql resume <id>` or Review/console). MCP `resume` is **decline-only** — agents cannot self-approve.
5. Human approves → `clawql resume <id>` / Review / console (never MCP approve):
   - Load pending; require `status === "pending"` and recompute `argsHash` match (tamper → reject).
   - WORM: `HUMAN_APPROVAL` with the operator principal (`approvedBy`).
   - **Atomic consume** before the side effect: conditional update
     `approved` → `outcome_unknown` where `argsHash` matches and `expiresAt` is still in the future
     (store clock — Postgres `now()`, never each replica’s wall clock). Zero rows → refuse.
   - WORM: `MANDATE_CONSUMED` (outcome unknown). REST execute attaches
     `Idempotency-Key: clawql-mandate:<executionId>` on the wire.
   - Run **exactly** the parked `operationId`/`args`/`fields`.
   - Finalize `outcome_unknown` → `completed` | `failed` (`MANDATE_FINALIZED`).
   - If the replica dies after consume, status stays **`outcome_unknown`**. OpenAPI ops that
     declare `Idempotency-Key` (or `x-clawql-idempotencyCapable`) may **Keyed retry** from Review
     (redrive with the same key; never a second consume). Otherwise mark applied / not applied.
     Do **not** blind-retry without the key.
   - **Keyed retry claim (audit 2.18):** authorizing a redrive compare-and-sets
     `redriveClaimedAt` / `redriveClaimedBy` under the store write lock. Concurrent claims lose.
     There is **no claim TTL** today: if the claimant crashes before finalize, the record stays
     claimed until an operator marks applied / not applied (a claim timeout is a later option).

## Denying, and sending the same call again

A person who denies a held call chooses one of two answers. "Deny once" is the default.

- **Deny once** refuses this request. The agent is told so the next time it sends the call. If it sends the call again after that, it makes a new request.
- **Deny and block** also refuses the same call (same operation and arguments) for the rest of the agent's session, with `status: "blocked"` and without a new item in Review. The gateway enforces it. It ends when the session ends, or earlier when a person lifts it in Review.

Both need the same role as approving. Each writes its own audit entry (`review.change_decline`, `review.change_decline_block`), and so does lifting a block (`review.change_unblock`). WORM gets `HUMAN_REJECTION` (with `blocksSession: true` for a block) and `HUMAN_BLOCK_LIFTED`.

**What counts as the session.**

| Client                                                                                | Session                             | When a client reconnects                                                             |
| ------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------ |
| Agent Chat                                                                            | The chat thread, for everyone in it | The same thread, so the block stays                                                  |
| Any other MCP client                                                                  | Its MCP session                     | A new MCP session, so the block no longer applies                                    |
| A request with no MCP session, such as the stateless protocol or a local stdio server | None                                | Nothing can be blocked. "Deny and block" is refused, and the call can be denied once |

An agent that wants to get around a block can open a new MCP session. The block still keeps the same session from sending the same call again and again.

While a call waits for a decision, sending it again returns the same `executionId`. It is not held twice, also when it is sent twice at once.

## Pending record

```json
{
  "version": 1,
  "executionId": "pex_…",
  "operationId": "…",
  "args": {},
  "fields": null,
  "argsHash": "sha256:…",
  "risk": { "level": "MEDIUM", "policy": "mandate", "source": "spec-default", "reason": "…" },
  "status": "pending",
  "createdAt": "ISO-8601",
  "expiresAt": "ISO-8601",
  "approvedAt": null,
  "completedAt": null,
  "consumedAt": null,
  "consumedBy": null
}
```

Default TTL: 24h (`CLAWQL_PENDING_EXECUTION_TTL_HOURS`). Expired records cannot be resumed.

## Surfaces

| Surface                                     | Action                                             |
| ------------------------------------------- | -------------------------------------------------- |
| MCP `execute`                               | Parks on mandate; returns `executionId`            |
| MCP `resume`                                | Decline only (`decision: decline`); refuse approve |
| CLI `clawql resume <executionId>`           | Operator approve; records principal on WORM        |
| CLI `clawql resume --decline <executionId>` | Deny once. With `--block`: deny and block          |
| CLI `clawql resume --unblock <executionId>` | Lift a block                                       |
| Review / console                            | Approve, deny once, deny and block, lift a block   |

## Elicitation (deferred wire-up)

Where the client supports MCP standard elicitation / ChatGPT MRTR, approve **inside** the call using existing `buildMandateApprovalForm` (MEDIUM only). v0.1 always parks so CLI / Cursor / Claude Code share one path; elicitation is an additive fast-path later.

## Security

- Resume never accepts alternate `args` — only the parked payload.
- Bypass is scoped to one `executionId` after **atomic consume**; it does not widen ATR or clear `block`.
- Concurrent resume / `approvedExecutionId` execute: at most one consume wins. **Managed multi-node:** Postgres `UPDATE … WHERE … AND expires_at > NOW() RETURNING` (`CLAWQL_PENDING_DATABASE_URL`). Single-node self-host may use SQLite. Formal model: [`formal/tla/mandate/`](../../../formal/tla/mandate/).
- Pending files are `0600`; args may contain secrets — **not** included in default home sync.
- Pre-launch audit hunt for historical double-execute: `node scripts/formal/audit-mandate-double-execute.mjs`.
