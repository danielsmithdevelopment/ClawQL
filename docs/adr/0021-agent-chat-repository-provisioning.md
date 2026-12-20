# ADR 0021: Cloud Agent Chat provisions real repository checkouts

- Status: Accepted
- Date: 2026-12-18
- Related: [ADR 0020 Cloud Agent Chat harvest](./0020-cloud-agent-chat-harvest.md), [ADR 0017 ACP-first adapters](./0017-agent-client-protocol-first-adapters.md), [console ↔ runner protocol](../dashboard/cloud-agent-chat-runner-protocol.md), [never-build](../release/cloud-agent-chat-never-build.md)

## Context

Tracks M0–E shipped a governed Agent Chat cockpit, but a new thread still materializes an empty `Dashboard/agent-workspaces/<sessionId>` directory. Competitors (and operators' muscle memory from T3 Code, Orca, and similar products) start from a **real clone or worktree** of a connected repository. Without that, Open pull request, branch diffs, and revert-on-real-trees cannot become enterprise-ready.

ADR 0020 forbids rebuilding the enterprise runner inside Next.js (process supervision, worktrees, terminals). Workspace **binding** for the existing `local_fallback` path is not that rebuild: the console already owns an org-scoped session leaf and already runs `git` / `gh` there for Track C4.

## Decision

| Topic                      | Rule                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ownership (remote)         | When `runnerKind=remote`, the console materializes the repository into the session workspace **before** `session.start`, the same way `local_fallback` does. The console then sends the resolved absolute `workspaceRoot`. The runner derives that path from the credential, refuses a mismatch, and spawns in the prepared checkout. The runner does not treat a caller path as the spawn cwd. |
| Ownership (local_fallback) | The console may `git clone` (or refresh) into the already-asserted session workspace leaf, using the org's GitHub token the same way C4 open-PR does (`CLAWQL_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`). That is workspace materialization, not a second runner.                                                                                                                             |
| Binding shape              | Every coding-agent session records `repository: { fullName, owner, name, ref, cloneUrl, headSha?, provisionedAt? }` on the journal. Labels shown in the thread come from that binding, not from inventing a path.                                                                                                                                                                               |
| Empty dirs                 | Local-model-only threads may keep an empty workspace. **Coding-agent** turns require a repository binding on first send (fail closed with an honest reason if clone cannot run).                                                                                                                                                                                                                |
| Credentials                | Tokens stay in env / org vault. Journal `cloneUrl` is **derived** (`https://<allowlisted-host>/<owner>/<name>.git`). Clients must not supply `cloneUrl`. Askpass only for allowlisted HTTPS hosts. Process argv and activity notes must not embed bearer tokens.                                                                                                                                |
| `file://` clones           | Only when `NODE_ENV !== "production"` **and** `CLAWQL_E2E_HARNESS === "1"` (same double gate as e2e approval proofs). Blocks cross-tenant `file://` reads of other orgs' workspaces.                                                                                                                                                                                                            |
| Host allowlist             | Default `github.com`. Override with comma-separated `CLAWQL_AGENT_CHAT_GIT_HOSTS`.                                                                                                                                                                                                                                                                                                              |
| Protocol                   | `session.start` gains an optional `repository` object (`fullName`, `cloneUrl`, `ref`) where `cloneUrl` is server-derived. Runners that ignore it are non-conformant for enterprise provisioning; local_fallback performs the clone itself.                                                                                                                                                      |
| Caps honesty               | File-walk checkpoints remain capped. Git-backed before-state (launch L2) is the path that restores real trees; this ADR does not claim uncapped walk restore.                                                                                                                                                                                                                                   |

## Non-goals

- Implementing the full enterprise runner in this repository.
- Reading another application's credential files.
- Claiming process survival across console restarts without a remote runner (still Track D / L5).

## Consequences

- New Agent Chat composer collects `owner/name` + ref (and may list repos via `gh` when a token exists).
- `assertSessionWorkspaceEffect` still gates the leaf; provision fills it with a git checkout before ACP `newSession`.
- Remote `session.start` envelopes carry the same binding so runners and console stay aligned.
- Follow-on L2 switches revert before-state to git refs once `.git` exists in the workspace.
