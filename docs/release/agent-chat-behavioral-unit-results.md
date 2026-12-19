# Agent Chat behavioral unit results

**As of:** 2026-12-18 (this Cloud Agent environment). Companion to the Launch rows in [`cloud-behavioral-test-plan.md`](./cloud-behavioral-test-plan.md).

This is **not** a production-build staging pass. The plan still requires every Launch row on the production images (`NODE_ENV=production`, harness unset). What follows is the automated coverage that ran here, plus honest residuals.

## Commands

```bash
# dashboard Agent Chat unit
cd apps/dashboard && npx vitest run src/lib/managed/live/agent-chat*.test.ts \
  src/lib/managed/agent-chat-privacy.test.ts src/lib/effect-exit-message.test.ts --testTimeout=30000
# 25 files, 136 tests passed

# session lifecycle wire (includes ACS-01 403 + ACR-12 403)
cd apps/dashboard && npm run test:d6b-wire -- src/app/api/managed/agent-chat/agent-chat-lifecycle.wire.test.ts
# 6 tests passed

# turn token / OAuth refuse / child env / gateway compose
npx vitest run packages/clawql-auth/src/inbound/agent-chat-turn-token.test.ts \
  packages/clawql-auth/src/inbound/mcp-oauth.test.ts \
  packages/clawql-agents/src/acp/child-env.test.ts src/gateway-auth.test.ts

# privacy suite
npm run test:agent-chat-privacy
```

## What the unit run proved

| IDs                                    | Unit / wire evidence                                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| ACR-03, ACR-04, ACR-05, ACR-06, ACR-07 | `agent-chat-provision.test.ts` — ignore attacker `cloneUrl`; refuse `file://` outside e2e; reject `..`; origin equality; `insteadOf` rewrite |
| ACR-02                                 | HTTPS provision disk walk when a GitHub token is present; **skipped here** when no token                                                     |
| ACR-08, ACR-11, ACR-13                 | `agent-chat-repo-materialize.test.ts` — sequential and **parallel** worktrees (base clone lock), evict refused, ext4 falls back to worktree  |
| ACR-10                                 | `agent-chat-repository-registry.test.ts` — two bound sessions marked; base retained                                                          |
| ACR-12, ACS-01                         | lifecycle wire — member `add_repository` and cross-owner mutate return **403** (Cause.reasons mapping)                                       |
| ACK-01, ACK-03, ACK-05, ACK-06, ACK-10 | `agent-chat-revert.test.ts`                                                                                                                  |
| ACK-02, ACK-07                         | `agent-chat-git-diff.test.ts` — gc then restore from anchored ref; per-worktree refs                                                         |
| ACK-08, ACK-09                         | worktree session soft-delete + teardown-honesty test                                                                                         |
| ACC-01–ACC-04, ACC-06, ACC-07          | `agent-chat-model-secrets.test.ts`                                                                                                           |
| ACC-05                                 | `child-env.test.ts` — host keys and `GITHUB_TOKEN` stripped                                                                                  |
| ACG-02, ACG-03, ACG-07, ACG-08, ACG-14 | mcp-inject + governance tests                                                                                                                |
| ACG-04, ACG-05                         | turn-token TTL expiry; compose falls through then still refuses; orgId binding                                                               |
| ACG-06                                 | `mcp-oauth.test.ts` refuses turn JWTs                                                                                                        |
| ACG-09                                 | 2026-12-18 fixture: remote turn journals **ClawQL MCP skipped** when the gateway URL is unset                                                |
| ACG-10, ACG-12, ACG-13                 | permission timeout resolves `reject-once`; digest + passkey refuses                                                                          |
| ACG-11                                 | journal wake after in-process waiters cleared; copy in `orphanWorkingAfterRestart`                                                           |
| ACS-04, ACS-05, ACS-06, ACS-07         | delete tombstone + retained messages + chain row; fork `createdByUserId`; local-model policy + `wormEntryId`; queued send recorded           |

## Residuals (do not claim otherwise)

- **ACG-09:** the 2026-12-18 unit run recorded a remote turn with MCP skipped because that fixture left the gateway URL unset. On current `main`, a reachable runner receives `mcpServers` on `session.start` when gateway URL and signing secret are set. Missing gateway config still journals `ClawQL MCP skipped` and names the missing config. An unreachable runner URL falls back to `local_fallback`.
- **ACK-03:** git workspaces restore from the anchored before-ref even past the 40-change walk cap; the refuse-on-cap path is the non-git walk.
- **ACR-09:** retargeted to `ensure_repository_base`. Session leaves do not re-clone under ADR 0023.
- **ACG-11:** parked **decision** is durable; a console restart still kills `local_fallback` ACP children.
- **ACS-06:** local-model turns already journal a real policy decision and chain id on `main` (the earlier “pending #1795” note is stale).
- **Launch screenshots** (ACR-01, ACR-09, ACK-04, ACC UI labels, ACG-01/02/08/14, ACS-07) still need the production-build staging run.
- Real CoW-volume materialization remains Later.

## Cause-shape sweep

Org delete (`extractOrgDeleteError`) and org export walked `failures` / `_tag === "Fail"` and missed Effect 4 `cause.reasons`. Both now use `firstEffectFailureError`. Passkey recovery already walked `reasons`. Agent Chat 403 mapping uses the same helper.

## Defect found while wiring ACS-01

Ownership refusal already threw `AgentChatSessionForbiddenError`, but `/api/managed/agent-chat` mapped it to **400** because Effect 4 stores Fail errors on `cause.reasons`, not `cause.failures`. The route now returns **403**.

Parallel first materialize of two leaves raced on the shared base clone (`destination path '.' already exists`). Base ensure is now serialized per org+repository.
