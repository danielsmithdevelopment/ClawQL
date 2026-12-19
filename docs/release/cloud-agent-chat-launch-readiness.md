# Cloud Agent Chat — launch readiness (honesty)

**As of:** 2026-12-18 (main cockpit M0–E merged; L1–L3 merged to `main` via #1783 / #1784 / #1785; L4 MCP-inject in flight on `cursor/agent-chat-l4-mcp-inject-f7e8`).

This page is the claims gate for Cloud Agent Chat launch copy. It lists what is **shipped on `main`**, what is **partial**, and what is still **missing**. It does not invent features.

## Editing this document

This file's job is to refuse overclaims. Changes require **human sign-off recorded in the pull request** (review approval or an explicit owner comment). Agents may propose edits; they must not treat their own PR description as that sign-off. Do not weaken refusals in [`cloud-agent-chat-never-build.md`](./cloud-agent-chat-never-build.md) or [`console-live-empty-org-honesty.md`](./console-live-empty-org-honesty.md) from this page.

## Sources of truth

| Source                                                                               | Role                                            |
| ------------------------------------------------------------------------------------ | ----------------------------------------------- |
| [`cloud-agent-chat-next-tracks.md`](./cloud-agent-chat-next-tracks.md)               | Track A–E status + launch-blocker IDs           |
| [`../adr/0020-cloud-agent-chat-harvest.md`](../adr/0020-cloud-agent-chat-harvest.md) | Product boundary (harvest, not a second runner) |
| [`cloud-agent-chat-never-build.md`](./cloud-agent-chat-never-build.md)               | Hard refusals                                   |
| [`agent-chat-privacy-suite-results.md`](./agent-chat-privacy-suite-results.md)       | Privacy gate outcome                            |
| `apps/dashboard/src/lib/managed/live/agent-chat-*.ts`                                | What the console actually does                  |

## Status legend

| Label       | Meaning                                                                          |
| ----------- | -------------------------------------------------------------------------------- |
| **Shipped** | On `main`, with tests or a release gate proving the claim                        |
| **Partial** | On `main` with honest limits, or implemented on a parallel branch not yet merged |
| **Missing** | Not available to claim in product copy                                           |
| **Pending** | Parallel PR exists or is in flight; treat as missing for launch copy until merge |

## L1–L5 — enterprise launch blockers (Dec 2026)

Checklist IDs from the Dec 2026 enterprise-readiness list (also summarized under Launch blockers in next-tracks).

| ID     | Gap                           | Status      | Evidence / honesty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ----------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1** | Real repository into session  | **Shipped** | On `main` (#1783): composer `owner/name` + ref; `local_fallback` clones into the session leaf (client `cloneUrl` never trusted); remote `session.start` carries the binding. Threads without a selected repo still start empty — that is intentional, not a missing provision path. Do not claim every thread is a checkout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **L2** | Revert on real trees          | **Partial** | On `main` (#1784 / #1791): capped file-walk revert plus `beforeGitRef` + `git restore` for tracked files when `.git` exists; checkpoint refs are anchored under `refs/clawql/checkpoints/`. Do not claim full-tree, binary, or untracked restore.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **L3** | Model credentials per org     | **Partial** | On `main` (#1785): org vault preferred → labeled host fallback + opaque `modelSecretRefs` for remote; `requireOrgVault` / `CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT` refuse host env. Host keys remain the default when the org does not require vault. Do not claim vault-only credentials for every org.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **L4** | Governance enforcement        | **Partial** | Track A on `main`: badges, audit links, heuristic injection alerts, governance summary. Parallel branch `cursor/agent-chat-l4-mcp-inject-f7e8` (**not on `main`**): mints a short-lived org+session Bearer into **`local_fallback` only** — a deployment with `runnerKind=remote` gets no MCP injection today. Gateway `composeGatewayBearerValidators` verifies the turn JWT ahead of MCP OAuth and the generic OAuth verifier **refuses** `token_use: agent-chat-turn` without that path. Journals real NativeToolGate **deny** rows from tool detail. Still pending: successful ClawQL allow/WORM correlation onto ACP rows, remote `session.start` `mcpServers`, and C18–C19 taint. Agent-native Edit/Bash stay **Outside gateway**. Path-scrape alerts remain **Heuristic**. Mint ≠ full enforcement correlation; enforcement story is local-only until remote inject lands. |
| **L5** | Turns survive console restart | **Missing** | Journal-backed **decision** durability is on `main` (parked allow/reject + digests). A console process restart still kills `local_fallback` ACP children. Turn continuation across console restart needs a reachable remote runner (Track D2 host binding + D4 `session.attach`). Do not claim “survives restart” without that qualifier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## S / R / E — session, runner, evidence

Residual claim buckets that sit beside L1–L5 (same Dec 2026 readiness pass). Letters are not Track A–E IDs.

| ID     | Topic                               | Status      | Evidence / honesty                                                                                                                                                                                                                                                                                |
| ------ | ----------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1** | Session lifecycle ops               | **Partial** | Journal statuses + attention sort (E1), browser detach without `stop_turn` (D4), orphan `working` rows blocked after console restart (D3). Parallel ops hardening may still land; do not claim durable agent processes without a remote runner (see L5).                                          |
| **R1** | Runner contract (console is a view) | **Partial** | D1 protocol schema + conformance on `main`. D2 labels `remote` vs `local_fallback` when `CLAWQL_AGENT_CHAT_RUNNER_URL` is set. Remote runner is **not** always-on; default path is labeled local fallback. Never-build: no second runner inside the web app.                                      |
| **E1** | Privacy / never-build evidence gate | **Partial** | E4 suite + release-tag hard gate on `main` (`npm run test:agent-chat-privacy`, results beside release notes). Binary/string scan + decoy credential probe ship. Full netns capture across install → launch → multi-agent session → quit remains phased. Do not claim packet-layer netns coverage. |

## Cockpit tracks (M0–E) — short honesty

| Track                         | On `main`? | Claim safely                                                                       |
| ----------------------------- | ---------- | ---------------------------------------------------------------------------------- |
| M0 journal schema             | Yes        | Versioned journal fields for parallel writers                                      |
| A Governance visible          | Yes        | Decided badges only; Outside gateway / Heuristic labeled                           |
| B Approvals hold              | Yes        | Decision durability + digests + high-tier WebAuthn; **not** agent-process survival |
| C Review loop                 | Yes        | Checkpoints, diff modes, text revert (capped), open PR through approval            |
| D Runner contract             | Yes        | Protocol + host label + workspace assert + browser detach; remote optional         |
| E Attention / reach / privacy | Yes        | Sort, push, mobile thread; privacy suite partial (see E1 above)                    |

## Claims that must not appear in launch copy

- Governance **enforcement** on ordinary agent-native ACP tool calls (Edit/Bash stay Outside gateway), or full enforcement before L4 MCP-inject merges and remote `mcpServers` lands.
- Parked turns or coding-agent processes that **survive a console process restart** on `local_fallback`.
- **Full** workspace restore (binaries, uncapped trees, untracked cleanup) from revert.
- Remote runner **always** hosting every thread.
- Vault-only model credentials for orgs that have not enabled `requireOrgVault`.
- Every Agent Chat thread being a provisioned repository checkout (composer must select a repo).
- Full network-namespace privacy capture as already shipping.
- Quarantined benchmarks as current numbers.
- Competitor jabs or third-party cockpit source reuse (ADR 0020 / never-build).

## Related

- Product surface: [`../dashboard/cloud-agent-chat.md`](../dashboard/cloud-agent-chat.md)
- Overnight slice context: [`cloud-agent-chat-overnight-decisions.md`](./cloud-agent-chat-overnight-decisions.md)
- Privacy results: [`agent-chat-privacy-suite-results.md`](./agent-chat-privacy-suite-results.md)
