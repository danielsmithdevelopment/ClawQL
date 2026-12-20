# Agent Chat: next tracks

The cockpit exists (M0–E on `main`). Launch copy must follow [`cloud-agent-chat-launch-readiness.md`](./cloud-agent-chat-launch-readiness.md) — disclosure is not enforcement, and L1–L5 / S/R/E gaps still constrain claims.

Track **A** (governance you can see) was the cheapest differentiator and is shipped: decided badges, audit links, heuristic injection alerts, and Outside gateway for ACP rows that never hit the MCP gateway. Gateway taint on ACP activity remains partial (L4). Remote `mcpServers` injection is on `main` (#1802); that does not make mint equal to enforcement correlation.

## Milestone 0 — the shared schema, first and alone

Every track below writes to the session journal. If they land in parallel against an unversioned schema they will collide on the same files all week. One agent lands this first, and nothing else starts until it merges.

#### M0 Version the session journal event schema

Add nullable fields that the five tracks all need: `policyDecision` (outcome plus the rule id that decided it), `taintLabels`, `wormEntryId`, `checkpointRef`, and a real `status` enum replacing the single idle state. Write the migration for journals already on disk.

**Done when:** an existing org journal loads unchanged under the new version, every field above round-trips, and each track can write its own field without touching another's.

Schema detail: [`../dashboard/cloud-agent-chat-journal-schema.md`](../dashboard/cloud-agent-chat-journal-schema.md).

## Track A — Governance you can see

The highest-value work and the cheapest. Owns the thread view and the work log rows.

Status: **shipped on `main`** (merged from `cursor/agent-chat-governance-visible-f7e8`). Honesty: ACP tools remain Outside gateway unless a real decision was recorded (L4 partial).

#### A1 A policy badge on every tool call

Each work-log row shows a **decided** outcome (parked, blocked, or person-allowed) and names the rule that decided it. ACP tool rows that never hit the gateway show **Outside gateway** — never a synthetic Allowed.

**Done when:** a thread that parks and a thread that is allowed are visually distinct at a glance, and no row claims a decision that nothing made.

#### A2 An audit link per action

Every recorded action carries its WORM entry id and deep-links into Audit filtered to that entry.

**Done when:** any tool call in any thread reaches its own audit row in one click, and the link survives a page reload.

#### A3 Injection alerts in the thread

When a file, issue or page the agent read carries an untrusted label, the thread says so and names the source. Until C18/C19 taint is wired onto ACP activity, path-scrape alerts are labeled **Heuristic** so they are not mistaken for gateway taint.

**Done when:** a repository seeded with an instruction inside a README produces a visible alert naming that file (honestly labeled), and a clean repository produces none.

#### A4 A per-thread governance summary

Counts of parked, blocked and flagged content for the session, at the top of the thread.

**Done when:** the summary matches a count of the rows beneath it, computed from the journal rather than the view.

## Track B — Approvals that hold

Governance that drops on restart is not governance. Owns the permission path and Review.

Status: **shipped on `main`** (merged from `cursor/agent-chat-approvals-hold-f7e8`). Honesty: decision durability only — see B1 and L5.

#### B1 Move parked waiters out of process

Back them with the journal rather than a process map, so a pending **decision** survives a console restart and can be resolved from any instance. The coding-agent turn itself does **not** continue on `local_fallback` after a real console process restart (L5 / Track D).

**Done when (decision durability):** park a turn, clear or lose the in-process waiter map, approve from a second instance against the same `argumentDigest`, and the journal records the decision. **Not** done when: the original ACP child continues after a real console process kill — that needs a remote runner (D2 + D4).

**Landed (honesty):** the in-process waiter map is a fast path; `waitForAgentPermission` re-reads the journal after `clearAgentPermissionWaitersForTests()`, and allow/reject bind to `permissionArgumentDigest`. That proves **decision durability**, not **agent-process survival**. Clearing the Map in one Node process is not a real console restart: a real restart kills the child ACP process holding the coding agent, so the approval can resolve and be recorded while the agent itself is gone. The turn cannot actually continue until Track D moves process ownership to a remote runner (D2 host binding + D4 `session.attach`). Do not claim "survives restart" without that qualifier.

#### B2 Bind approval to the exact arguments

Record a digest of the arguments or diff at park time and re-check it at approve time. A changed request refuses and re-parks rather than proceeding.

**Done when:** mutating the pending arguments between park and approve produces a refusal naming the mismatch.

#### B3 Passkey for the high tier

The follow-on named in ADR 0020. Consequential agent-chat approvals take the same passkey challenge as mandate changes.

**Done when:** a high-tier action cannot be approved without the challenge, on desktop and phone.

**Shipped (desktop + browser WebAuthn):** `approve_challenge` on `/api/managed/agent-chat` binds the challenge to `argumentDigest` via the same `issueApproveChallengeEffect` / `verifyApproveAssertionEffect` path as mandate Review (`kind=agent_chat_permission`). High-tier `allow-once` refuses without a verified assertion (or e2e harness proof). The desktop client prompts WebAuthn before Allow. Phone uses the same browser path when WebAuthn is available.

#### B4 Write the decision, with the approver

Approve and reject both write to WORM and the journal, carrying who decided and against which digest.

**Done when:** every approval in a session is reconstructable from the audit chain alone.

## Track C — The review loop

Table stakes rather than differentiator, but it is what people judge the product by. Owns the Changes pane.

#### C1 Per-turn checkpoints

Snapshot the workspace at each turn boundary, hanging off the work log that already exists, so review and undo work turn by turn.

**Done when:** the diff for one turn shows exactly what that turn changed, on a thread with several turns.

Checkpoints persist under `Dashboard/agent-checkpoints/<sessionId>/` (`agent-chat-checkpoints.ts`). Each finished ACP turn writes a checkpoint, sets `session.checkpointRef`, and appends a work-log row. The Changes pane turn selector loads a prior turn via `?sessionId=&checkpointRef=`.

#### C2 Diff panel modes

Per turn, whole branch and unstaged; split and unified; hide whitespace; and a view of edits the person made themselves.

**Done when:** each mode is reachable without a reload and a binary or renamed file renders without breaking the pane.

Modes API: `GET /api/managed/agent-chat?sessionId=&diffScope=turn|branch|unstaged` (`agent-chat-diff-modes.ts`). UI toggles under `data-testid="agent-chat-diff-modes"` (no reload). Tip snapshots enable unstaged vs person-edit filtering.

#### C3 Revert to any message

Roll a conversation back, optionally restoring files. Record the revert in the journal and the audit chain, so undoing is as traceable as doing.

**Done when:** revert then re-run leaves no orphaned files, and the revert itself appears in Audit.

Whole-turn slice: checkpoints store `beforeFiles` (+ `beforeFilesTruncated` / `changesTruncated` when a soft cap was hit) and, when the session workspace has `.git`, `beforeGitRef` (anonymous `git stash create` object, or `HEAD` when clean). `revert_turn` seals intent on the durable audit chain **before** any workspace mutation (fail closed).

- **Non-git workspaces:** restores text files ≤ 64 KB from the file-walk snapshot; truncated before-snapshots or change lists **refuse** revert.
- **Git workspaces:** prefers `git restore --source=<beforeGitRef> --worktree --staged .` for **tracked** files (covers trees beyond the ≤200-file walk; binaries included when git has them). Still deletes only checkpoint-recorded `added`/`renamed` paths — no `git clean` / no `reset --hard`. Truncated file walks do **not** refuse when `beforeGitRef` is present; a truncated change list still restores tracked files but the activity note says untracked additions beyond the recorded set may remain. This is **not** a claim of full-tree / untracked restore.

Outcome seal: intent id correlated; retry once; on persistent failure degrade — journal still syncs with seal-failed / `wormEntryId: null`. Unsafe snapshot keys are dropped and counted in the activity note. UI label remains **Revert text changes** for the walk path; git restores surface as **Reverted tracked files (git)**. Mid-message revert without a checkpoint remains deferred.

#### C4 Commit, push, open a pull request

One action, with a generated description, plus a view of the pull request's comments and reviewers.

**Done when:** a finished thread reaches an open pull request without leaving the console, and the push itself passes through the approval path.

**Shipped (console slice):** Changes pane **Open pull request** parks a high-tier permission (`kind=open_pull_request` in `argumentsJson`) with a generated title/body/branch. Allow-once (passkey when B3 is live) commits, pushes `origin`, and runs `gh pr create`; the session stores `pullRequest` (url, reviewers, comments). Requires a workspace `origin` remote and `CLAWQL_GITHUB_TOKEN` / `GH_TOKEN` for `gh`. No remote ⇒ explicit refusal.

**Shipped (check follow-through):** After a pull request is stored, the console polls GitHub (`watch_pull_request`) for check runs and combined status while that thread is selected. This poll is the fallback when a GitHub webhook secret is not configured. It does not watch unselected threads. The poll still runs for the selected thread after a webhook secret is set.

**Shipped (webhook follow-through):** When `CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET` or `GITHUB_WEBHOOK_SECRET` is set, `POST /api/webhooks/github/agent-chat` verifies `X-Hub-Signature-256` and matches `pull_request`, `check_suite`, `check_run`, and pull request review or comment events to the org thread that opened that pull request, including unselected threads. Failed checks, reviews, comments, and merge conflicts are journaled and queue a follow-up. Check names, review text, and comment bodies stay quoted as untrusted data. Unsigned or wrong-secret requests are refused. The console does not merge. This is not a readiness sign-off.

## Track D — The runner contract

The guard against the expensive mistake: rebuilding the runner inside the console. Owns the boundary, not the console UI.

#### D1 Publish the session protocol boundary

One typed event stream the console speaks to a runner, schema defined once and generated for both sides, so the console and the runner cannot drift.

**Done when:** the console compiles against the generated schema and a conformance suite runs in both repositories.

Schema + fixtures: [`../dashboard/cloud-agent-chat-runner-protocol.md`](../dashboard/cloud-agent-chat-runner-protocol.md) · Effect Schema in `packages/clawql-agents/src/console-runner/` · JSON Schema `packages/clawql-agents/schemas/console-runner-session.protocol.v1.json`.

#### D2 Prefer the runner, label the fallback

When a runner is reachable, the console is a view over it. Starting a local CLI stays as a fallback and says so in the interface.

**Done when:** a thread shows which host it is running on, and no console code path duplicates a runner responsibility.

Host binding: `agent-chat-runner-host.ts` probes `CLAWQL_AGENT_CHAT_RUNNER_URL`, posts protocol envelopes to `/v1/session` when remote, otherwise labels `local_fallback` in the journal and thread header (`data-testid="agent-chat-host"`).

#### D3 Assert the worktree invariant through the runner

Verify before start, fail closed when a workspace cannot be confirmed, re-verify before each turn, reconcile against git after a restart. Assert it; do not reimplement it.

**Done when:** a property test driving random start, interrupt, restart and close sequences never lets an agent run outside its own workspace.

Local-fallback assert: `agent-chat-workspace-invariant.ts` realpath-confirms `Dashboard/agent-workspaces/<sessionId>` under the org home before ACP start and again before `newSession`. Orphan `working` journal rows with no in-process live turn are blocked (console restart honesty). Property harness: `agent-chat-workspace-invariant.property.test.ts`. Remote runner still owns worktree creation; the console only asserts the path it claims.

#### D4 Sessions outlive the client

Closing the browser or restarting the console must not kill a running thread. Reopening shows the same live session.

**Done when:** close the tab mid-turn, reopen, and the turn is still running with its output intact.

Browser-close path: HTTP `detach: true` keeps the turn in-process; the UI polls and never calls `stop_turn` on unmount. Reopen of a `remote` session posts `session.attach` (`attachConsoleRunnerSessionEffect` / `reattachAgentChatSessionEffect`). Honesty: a **console process** restart does not keep a local_fallback ACP alive — that requires a remote runner (never-build: no second runner in the web app).

## Track E — Attention and reach

Independent of the others; safe to run alongside everything.

#### E1 Real statuses, ordered by who needs a person

Working, waiting on approval, blocked, done, idle — on every thread row, with the list sorted so what needs attention is first.

**Done when:** with several threads running, the one waiting on a person is always at the top without filtering.

Sort lives in `apps/dashboard/src/lib/managed/live/agent-chat-attention.ts` (journal list + client sidebar). Rank: `waiting_approval` → `blocked` → `working` → `idle` → `done`.

#### E2 A parked approval reaches the phone

Push on park, opening the exact thread, with approve and reject available there.

**Done when:** parking a turn produces a notification that deep-links to that thread, and approving from the phone continues it.

Park path calls `notifyAgentChatParkedEffect` (`agent-chat-push.ts`) → Expo push with `type: agent_chat_approval` and URL `/app/agent-chat/<sessionId>`. Mobile deep link + `app/agent-chat/[id].tsx` load the thread and expose Allow once / Reject.

#### E3 Mobile thread view

Work log, diff review, approve, reject and cancel. The existing app extends; no second app.

**Done when:** a thread can be followed and resolved end to end from the phone.

Mobile `app/agent-chat/[id].tsx` shows messages, work log, changes, Allow/Reject, and Cancel turn (`stopAgentChatTurnEffect`).

#### E4 The privacy suite as a release gate

Network-namespace capture across install, launch, a multi-agent session and quit; decoy credential files proving no reads with agents disabled; binary scanning for baked-in endpoints. This turns the never-build list from an intention into a test.

**Done when:** a release cannot be tagged while the suite is red, and results publish beside the release notes.

Status: **shipped as a release gate (partial coverage).** Suite: `npm run test:agent-chat-privacy` → `scripts/security/agent-chat-privacy/`. Hard gate in `scripts/release/git-release-tag.sh`. Results: [`agent-chat-privacy-suite-results.md`](./agent-chat-privacy-suite-results.md). CI: `.github/workflows/agent-chat-privacy.yml`.

Still phased: full netns capture across install → launch → multi-agent session → quit (packet layer). Today's netns step is an optional inventory-only smoke via `c15-netns-enter.sh`.

## Launch blockers (enterprise readiness)

Parallel gaps after the M0–E cockpit. Status for launch copy: [`cloud-agent-chat-launch-readiness.md`](./cloud-agent-chat-launch-readiness.md).

| ID  | Gap                           | Direction                                                                                                                                                                                                                                                                                                                     |
| --- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | Real repository into session  | **On `main` (#1783 / ADR 0021 / ADR 0023).** Org registry + shared base; sessions materialize via CoW→worktree→copy (worktree primary on ext4).                                                                                                                                                                               |
| L2  | Revert on real trees          | **On `main` (#1784 / #1791 / #1801).** Git restore for tracked files. When the pre-turn untracked set was recorded, revert removes untracked files the turn introduced. A capped fallback can leave additions behind. File-walk revert still skips binary paths.                                                              |
| L3  | Model credentials per org     | **On `main` (#1785 / #1831).** Org vault preferred over host env; `requireOrgVault` opt-in. When that setting is on, a key-based provider is available only with an org vault binding. Claude Code stays outside the gate because it signs in with its own account.                                                           |
| L4  | Governance enforcement        | Mint ships for both `local_fallback` and `remote` (#1794 / #1802). A reachable runner receives `mcpServers` on `session.start`. Generic OAuth refuses turn JWTs. Still pending: allow/WORM correlation and C18–C19 taint. Mint ≠ enforcement correlation.                                                                     |
| L5  | Turns survive console restart | Decision durable, process not. A local provider routes to `local_fallback` by provider kind (#1833), even when a runner is reachable. A coding agent prefers the runner; if the runner is not up, the turn stays on `local_fallback` and a console restart kills that coding-agent process. Runner host is on `main` (#1802). |

S / R / E residual buckets (session lifecycle, runner contract, privacy evidence): same readiness page.

## Running these in parallel

- **M0 is serial.** One agent, merged before anything else starts. It is the only contended file set.
- **A and B both touch the turn path.** Give them to the same agent in sequence, or land A1 and A2 before B starts writing decisions.
- **C, D and E are independent** of each other and of A and B after M0. Three agents can run them without coordination.
- **D1 blocks D2 to D4** and nothing else. Start it early so the rest of D is not waiting.
- **E4 can start immediately** and run the whole time; it gates releases rather than features.

## Launch blockers (enterprise readiness)

Parallel tracks after M0–E cockpit:

| ID  | Gap                           | Direction                                                                                                                                                                                                                                  |
| --- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| L1  | Real repository into session  | ADR 0021 on `main`; ADR 0023 org registry + shared-base materialization (worktree primary until Cloud volume supports CoW)                                                                                                                 |
| L2  | Revert on real trees          | Git restore on `main` (#1784 / #1791 / #1801). Turn-introduced untracked files are removed when the pre-turn set was recorded; a capped fallback can leave additions; file-walk skips binary paths                                         |
| L3  | Model credentials per org     | Org vault preferred on `main` (#1785); host fallback unless `requireOrgVault`. With that setting on, the gate is default-deny (#1831): only an org vault binding makes a key-based provider available. Claude Code stays outside the gate. |
| L4  | Governance enforcement        | Mint on `main` for `local_fallback` and `remote` (#1794 / #1802). Allow/WORM correlation and C18–C19 taint still partial                                                                                                                   |
| L5  | Turns survive console restart | Decision durable, process not. Local provider routes to `local_fallback` by provider kind (#1833), not by runner absence. Coding agent prefers the runner; if the runner is down, the turn stays on `local_fallback`.                      |

## Standing rules for this work

- **Do not rebuild the runner in the console.** If a task seems to need process supervision, worktree management or terminal ownership inside the web app, it belongs in Track D instead.
- **No third-party source without a new ADR** naming the files, the commit and the notices, per ADR 0020. The static guard stays green.
- **The launch-honesty document** ([`cloud-agent-chat-launch-readiness.md`](./cloud-agent-chat-launch-readiness.md)) **needs human sign-off** recorded in the pull request. It is the file whose job is to refuse overclaims, so the builder does not get to treat their own PR text as that sign-off.
- **No claim without a test.** Anything that would appear in product copy ships with the check that proves it, and quarantined numbers are never cited as current.
- **Document decisions as you go,** with the reasoning, so a morning review can follow why rather than only what.
- **A surface may only display a decision that something actually decided.** If the data is not there, show the absence (or label the path as outside the gateway / heuristic) rather than a default. Never claim governance the system does not enforce.
