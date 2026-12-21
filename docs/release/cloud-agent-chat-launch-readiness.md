# Cloud Agent Chat — launch readiness (honesty)

**As of:** 2026-12-19 (main cockpit M0–E merged; L1–L3 via #1783 / #1784 / #1785; L4 per-turn MCP inject via #1794 on `local_fallback` and via #1802 on remote `session.start` `mcpServers`).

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

| ID     | Gap                           | Status      | Evidence / honesty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ----------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1** | Real repository into session  | **Shipped** | On `main` (#1783): composer `owner/name` + ref; `local_fallback` clones into the session leaf (client `cloneUrl` never trusted); remote `session.start` carries the binding. Threads without a selected repo still start empty — that is intentional, not a missing provision path. Do not claim every thread is a checkout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **L2** | Revert on real trees          | **Partial** | On `main` (#1784 / #1791 / #1801): capped file-walk revert plus `beforeGitRef` + `git restore` for tracked files when `.git` exists; checkpoint refs are anchored under `refs/clawql/checkpoints/`. When the pre-turn untracked set was recorded, revert also removes untracked files the turn introduced, via porcelain. If that porcelain pass falls back to the capped change list, additions beyond the cap may remain. File-walk revert still skips binary or oversized paths. Do not claim a full-tree or binary restore.                                                                                                                                                                                                                                                                   |
| **L3** | Model credentials per org     | **Partial** | On `main` (#1785): org vault preferred → labeled host fallback + opaque `modelSecretRefs` for remote; `requireOrgVault` / `CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT` refuse host env. Host keys remain the default when the org does not require vault. Do not claim vault-only credentials for every org.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **L4** | Governance enforcement        | **Partial** | Track A on `main`: badges, audit links, heuristic injection alerts, governance summary. The mint ships for both `local_fallback` and `remote` (#1794 / #1802): `local_fallback` injects in-process, and a reachable runner receives `mcpServers` on `session.start`. Gateway `composeGatewayBearerValidators` verifies the turn JWT ahead of MCP OAuth, and the generic OAuth verifier **refuses** `token_use: agent-chat-turn`. NativeToolGate denies journal as real decisions. Still pending: successful ClawQL allow/WORM correlation onto ACP rows, and C18–C19 taint. Agent-native Edit/Bash stay **Outside gateway**. Path-scrape alerts remain **Heuristic**. Mint ≠ enforcement correlation.                                                                                             |
| **L5** | Turns survive console restart | **Partial** | Journal-backed **decision** durability is on `main`. A fresh console tries to start a loopback runner and binds `remote` only after `GET /health` succeeds. L5 stays **decision durable, process not** until that probe has been measured on the deployment the copy describes. If the runner does not come up, the thread stays on `local_fallback`, and a console restart still kills those ACP children. Do not claim “survives restart” for a deployment that is still on `local_fallback`. Residual: after this console starts, list/open journals whether a previously working turn's process survived (`remote` attach) or did not (`local_fallback` ACP, local-model completion). That honesty is not process survival on `local_fallback`. Needs human sign-off before this row changes. |

## S / R / E — session, runner, evidence

Residual claim buckets that sit beside L1–L5 (same Dec 2026 readiness pass). Letters are not Track A–E IDs.

| ID     | Topic                               | Status      | Evidence / honesty                                                                                                                                                                                                                                                                                                                                                            |
| ------ | ----------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1** | Session lifecycle ops               | **Partial** | Journal statuses + attention sort (E1), browser detach without `stop_turn` (D4), orphan `working` rows blocked after console restart (D3). Do not claim durable agent processes unless that deployment has a reachable runner (see L5). If the loopback runner does not answer, the thread stays on `local_fallback`.                                                         |
| **R1** | Runner contract (console is a view) | **Partial** | D1 protocol schema + conformance on `main`. #1802 shipped the runner host. When no URL is set, the console starts the same host as a separate loopback process and labels `remote` only after `GET /health` succeeds. If that probe fails, the thread stays `local_fallback`. Never-build: no second runner inside the web app. Needs human sign-off before this row changes. |
| **E1** | Privacy / never-build evidence gate | **Partial** | E4 suite + release-tag hard gate on `main` (`npm run test:agent-chat-privacy`, results beside release notes). Binary/string scan + decoy credential probe ship. Full netns capture across install → launch → multi-agent session → quit remains phased. Do not claim packet-layer netns coverage.                                                                             |

## Cockpit tracks (M0–E) — short honesty

| Track                         | On `main`? | Claim safely                                                                                  |
| ----------------------------- | ---------- | --------------------------------------------------------------------------------------------- |
| M0 journal schema             | Yes        | Versioned journal fields for parallel writers                                                 |
| A Governance visible          | Yes        | Decided badges only; Outside gateway / Heuristic labeled                                      |
| B Approvals hold              | Yes        | Decision durability + digests + high-tier WebAuthn; **not** agent-process survival            |
| C Review loop                 | Yes        | Checkpoints, diff modes, text revert (capped), open PR through approval                       |
| D Runner contract             | Yes        | Protocol + host label + workspace assert + browser detach; remote optional                    |
| E Attention / reach / privacy | Yes        | Sort, park push, turn-complete Expo push, mobile thread; privacy suite partial (see E1 above) |

## Claims that must not appear in launch copy

- Governance **enforcement** on ordinary agent-native ACP tool calls (Edit/Bash stay Outside gateway), or a claim that minting the turn token is full enforcement correlation.
- Command-pane shell commands passing through the gateway. They are admin-only, journaled, and sealed on the audit chain, and they stay Outside gateway. The pane is a one-shot command runner, not an interactive terminal.
- An interactive terminal on a runner that has no `python3`. The PTY helper needs `python3`. Allow once covers one admin and one thread for 15 minutes. A second admin does not inherit that grant. The decision and the PTY start are sealed on the audit chain before the grant is stored or the shell starts. The terminal stays Outside gateway.
- A URL pane that starts or discovers a dev server. It only shows an address a person typed.
- Autonomous agent-to-agent delegation through MCP. Start child thread is a console action: the child inherits org and repository, keeps its own journal and composer, and still requires approval. Copy for another agent forks the thread and a person chooses the next agent. It is not delegation.
- A coding agent starting a child thread through the injected ClawQL MCP server.
- A hosted browser when Chromium cannot start on the runner, or when no runner is reachable. The console then says the browser is unavailable. It does not present an iframe as a browser.
- Discovery of servers that did not start with a working directory inside the session workspace.
- Hosted-browser navigation to any address other than a discovered loopback port for that session workspace. A typed or posted URL is not a way around that list.
- A hosted browser that starts the person's app. It only reaches a server already listening, and only when that process working directory is the session workspace. It does not start that server.
- Hosted-browser page requests to a host other than `127.0.0.1`, including cloud metadata addresses.
- A hosted-browser window, frame, or worker whose requests skip the loopback interception. New targets are paused until that interception is attached.
- Parked turns or coding-agent processes that **survive a console process restart** on `local_fallback`. Decision durability is not process survival. Say turns survive restart only for a deployment whose runner URL is actually running. After restart the journal names whether the runner still has the agent process; a local-model turn did not survive the console restart.
- **Full** workspace restore (binaries, uncapped trees) from revert. Git revert can remove untracked files the turn introduced when the pre-turn untracked set was recorded; a capped fallback can still leave additions behind.
- Remote runner **always** hosting every thread. If the loopback runner does not answer `GET /health`, the thread stays on `local_fallback`.
- Vault-only model credentials for orgs that have not enabled `requireOrgVault`.
- Every Agent Chat thread being a provisioned repository checkout (composer must select a repo).
- Full network-namespace privacy capture as already shipping.
- Quarantined benchmarks as current numbers.
- Competitor jabs or third-party cockpit source reuse (ADR 0020 / never-build).

## Related

- Product surface: [`../dashboard/cloud-agent-chat.md`](../dashboard/cloud-agent-chat.md)
- Overnight slice context: [`cloud-agent-chat-overnight-decisions.md`](./cloud-agent-chat-overnight-decisions.md)
- Privacy results: [`agent-chat-privacy-suite-results.md`](./agent-chat-privacy-suite-results.md)
