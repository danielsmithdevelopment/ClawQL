# ADR 0023: Repositories are org resources; sessions materialize from a shared base

- Status: Accepted (CoW remains opportunistic; worktree is the primary path until a Cloud volume answers otherwise — see [Open decision](#open-decision))
- Date: 2026-12-18
- Related: [ADR 0021 repository checkouts](./0021-agent-chat-repository-provisioning.md), [ADR 0022 org model secrets](./0022-agent-chat-org-model-secrets.md), [ADR 0020 Cloud Agent Chat harvest](./0020-cloud-agent-chat-harvest.md), [console ↔ runner protocol](../dashboard/cloud-agent-chat-runner-protocol.md), [never-build](../release/cloud-agent-chat-never-build.md)

## Context

ADR 0021 gave every coding-agent session a real checkout, and the dogfood clone of this repository confirmed the path end to end (allowlisted HTTPS, askpass, `headSha` recorded, `rev-list --count HEAD` = 1).

That design clones **per thread**, which has four consequences the product intent recorded on 17 Dec 2026 rejects:

1. A person re-states `owner/name` + ref on every new chat. Repositories are not a thing the org owns; they are a string each thread repeats.
2. Each session pays a full clone, and nothing is shared between sessions on the same repository.
3. A fresh clone holds no installed dependencies, so the first useful turn ("fix this and run the tests") fails at the first command. Installing per session does not scale.
4. `--depth 1 --single-branch` hides history, so `git log`, blame and bisect are unavailable to the agent.

The intent is that repositories are added once — the way custom API sources are added — authenticated once if private, and thereafter available to any chat without re-reference, visibly already provisioned.

ADR 0020 forbids rebuilding the enterprise runner in the console. A registry of **bindings and credentials** is plainly console territory, as Connections & keys already is. A shared **checkout** that sessions derive from sits closer to runner territory, so this ADR amends 0021 explicitly rather than arriving there by implementation.

## Decision

| Topic                   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registry                | Repositories become org-level records at `orgs/<orgId>/Dashboard/repositories.json`: `{ id, fullName, owner, name, host, defaultRef, addedBy, addedAt, baseState }`. Adding is an explicit action. Chats reference a registered repository by `id`.                                                                                                                                                                          |
| Client input            | Unchanged from ADR 0021 — clients never supply a clone URL. The registry stores `host` from the allowlist; the URL stays server-derived at every layer, including on journal re-read.                                                                                                                                                                                                                                        |
| Credentials             | Repository access resolves through the ADR 0022 path: org vault first, host env fallback, with `credentialSource` surfaced as it is for model secrets. No second credential mechanism. When `requireOrgVaultCredentials` lands it covers repositories as well as models.                                                                                                                                                     |
| Base materialization    | One base checkout per `(org, repository)` at `orgs/<orgId>/Dashboard/repo-bases/<repoId>`. Refreshed by an explicit fetch action or on a recorded policy — never implicitly per turn, so a turn's starting state is always nameable.                                                                                                                                                                                         |
| Session materialization | A session workspace is **derived from the base, never re-cloned**. Strategy by capability, highest available first: (1) filesystem copy-on-write clone where the volume supports reflink / `clonefile`; (2) `git worktree` off the base; (3) full clone. Chosen by runtime probe and recorded on the journal.                                                                                                                |
| Workspace invariant     | Unchanged. D3's `assertSessionWorkspaceEffect` still gates `agent-workspaces/<sessionId>` and every strategy materializes **into that leaf**, so containment and `git_toplevel_mismatch` keep working as written.                                                                                                                                                                                                            |
| Third-party hooks       | Any CoW tool that runs post-create hooks configured by files **inside the cloned tree** has those hooks disabled unconditionally on org-facing paths (for Rift, `--no-hooks`), enforced in code and covered by a test. Repository content must never cause command execution on the host.                                                                                                                                    |
| Dependency state        | The base may hold installed dependencies; CoW makes that free per session. The org stores the setup command. Install runs **in the base** when the session is a CoW copy, and in the session leaf when the strategy is worktree, copy, or clone, because those leaves do not inherit untracked `node_modules`. The command is never read from repository-supplied configuration. The exit status is recorded on the session. |
| Local include files     | Git worktree leaves do not inherit gitignored local config. An org admin stores relative paths on the registry (for example `.env.local`). After materialization those named files are copied from the org base into the session leaf when they exist. The list is never read from a file the repository controls. Copying does not execute the files. Paths that escape the base or the session workspace are rejected.     |
| Depth and history       | Base checkouts are treeless (`--filter=blob:none`) rather than `--depth 1`: full history, cheap, blobs on demand, and worktrees remain usable. Shallow stays only on the legacy per-thread path.                                                                                                                                                                                                                             |
| Turn checkpoints        | Where materialization is `cow`, a turn checkpoint may be a CoW snapshot of the session leaf, which supersedes the git stash object for that session and captures untracked files and binaries. Where it is `worktree` or `clone`, L2's git ref applies. Either way the before-state must be **anchored** — see Consequences.                                                                                                 |
| Removal                 | Removing a repository from the registry does not delete live session workspaces. It blocks new sessions and marks existing threads. Evicting a base requires that no live session references it.                                                                                                                                                                                                                             |
| Honesty                 | The thread shows which repository, which ref, which base revision, and which materialization strategy was actually used. No surface claims CoW on a volume that cannot do it.                                                                                                                                                                                                                                                |

## Open decision

**Does the Cloud org-home volume support copy-on-write?** CoW needs APFS, btrfs, or XFS with `reflink=1`, and a clone cannot cross a filesystem boundary — base and session leaves must sit on one such filesystem. On ext4 there is no reflink and CoW is unavailable; a container on overlayfs generally cannot do it either.

### Probe note (2026-12-18, Cloud agent VM)

On the current Cloud agent volume (`/dev/vdc`, **ext4**), `cp --reflink=always` fails with `Operation not supported`. Runtime probe therefore returns false and materialization selects **`git worktree`**, then plain copy. This does **not** yet answer the managed Cloud org-home volume used in production — that still needs a probe on the real mount — but it confirms the opportunistic design: never claim CoW when the filesystem cannot do it.

This decides which branch of _Session materialization_ is the common case, not the design:

- **Volume supports reflink** → CoW is the primary path, worktrees the fallback, and the CoW turn-checkpoint option above becomes worth building.
- **Volume does not** → either migrate the org-home volume (a storage change, not a feature), or ship `worktree` as the primary path and treat CoW as an opportunistic optimization that engages where a deployment happens to support it. **Shipped default:** worktree primary + CoW when the probe says yes.

The strategy is recorded as a runtime probe rather than a compile-time choice precisely so this question can be answered after the registry lands, and so self-hosted installs on arbitrary filesystems degrade predictably instead of failing.

## Non-goals

- Rebuilding the enterprise runner in this repository. When `runnerKind=remote` the runner still owns materialization; the console sends the binding.
- Per-session dependency installation.
- Deleting an org's base checkout on their behalf.
- Claiming a materialization strategy the filesystem cannot provide.
- Adopting an experimental third-party binary as the only path to a working session.

## Consequences

- **Git-backed checkpoints must anchor their before-state.** `git stash create` returns an unreferenced object, which `git gc` prunes past `gc.pruneExpire`, and `gc --auto` fires on its own as loose objects accumulate. A shared, long-lived base makes that likely rather than theoretical. Capture must write `git update-ref` against a clawql-owned ref, and checkpoint pruning must delete the ref. On linked worktrees the anchor is **`refs/worktree/clawql/checkpoints/<id>`** (per-worktree) so one session cannot `update-ref -d` another's anchors in the common store; plain clones / CoW copies keep `refs/clawql/checkpoints/<id>`.
- **Worktree teardown is explicit checkpoint deletion.** Per-worktree refs would otherwise disappear silently on `git worktree remove` / `prune`, leaving stash objects unreachable at the next base gc. Session soft-delete and any leaf cleanup path call `teardownSessionWorktreeEffect`: enumerate and delete `refs/worktree/clawql/checkpoints/*`, mark journal checkpoints `unrevertibleReason`, then remove the worktree. Base eviction (`evict_repository_base`) refuses while any linked worktree still points at the base **or** a live (non-deleted) session still binds the `repositoryId`.
- The journal gains `repositoryId` and `materialization` per session; the protocol's `session.start` carries both so a remote runner can honour or refuse the strategy rather than guess.
- The composer stops collecting `owner/name` per thread and picks from the registry; the existing entry flow becomes the "add a repository" action.
- The privacy suite gains a fixture asserting that no credential material persists in a base or a session leaf after provisioning — now testable against a real clone rather than asserted in prose.
- Disk becomes a resource with an owner: per-org budget, base eviction, and session-leaf cleanup all need policies that per-thread shallow clones did not.
- A third-party CoW dependency taking ownership of workspace materialization is a named decision with a review, not a dependency bump.
