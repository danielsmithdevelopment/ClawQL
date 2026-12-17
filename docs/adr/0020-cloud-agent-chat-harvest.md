# ADR 0020: Cloud Agent Chat harvests coding-agent behavior into a different interface

- Status: Accepted
- Date: 2026-12-17
- Related: [ADR 0017 ACP-first adapters](./0017-agent-client-protocol-first-adapters.md), [overnight decisions](../release/cloud-agent-chat-overnight-decisions.md), [never-build list](../release/cloud-agent-chat-never-build.md)

## Context

ClawQL Cloud is the managed console. The October runner work already chose Agent Client Protocol (ADR 0017), worktrees, and thin clients. A November privacy-first plan described a fork of a reference coding cockpit. The product intent recorded on 17 Dec 2026 is narrower: harvest the useful behavior into ClawQL's own interface. That interface is the Agent Chat tab in ClawQL Cloud.

This repository does not contain the enterprise runner. Cloud Agent Chat is a view over that runner when the runner is reachable. Until then, the console keeps an org-scoped session journal and starts only an official coding-agent CLI that is already installed. It does not rebuild the runner inside Next.js.

No third-party cockpit source is copied in this change. A later ADR is required before any MIT file is lifted, and that ADR must name the files, the commit, and the notices.

## Decision

| Topic            | Rule                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Surface          | Managed Cloud gets `/agent-chat`. The self-hosted dashboard chat stays on its current OpenClaw path.                                                                                       |
| Runner           | The console journals sessions and can start an official CLI over ACP. It does not replace the enterprise runner.                                                                           |
| Permissions      | A missing ACP permission handler answers `reject-once`. A present person may still choose `allow-once`. Sessions default to approval required. There is no Full access mode in this slice. |
| Review           | A parked coding-agent permission appears on Review. Approve or reject writes the journal. Mandate change approvals still require a passkey.                                                |
| Missing CLI      | If no official CLI can be started, the session is recorded as blocked with the reason. The console does not make up an agent reply.                                                        |
| Credentials      | Official CLIs keep their own logins. ClawQL does not read another application's credential files and does not reuse those tokens.                                                          |
| Cloud vs desktop | Cloud use of Agent Chat does not require the desktop app. The web console is the Cloud client.                                                                                             |
| Privacy          | The never-build list is the product boundary. A static guard covers the Cloud Agent Chat files. A network-namespace privacy suite remains a later gate.                                    |
| Sessions nav     | `/sessions` returns to launch nav once the live loader reads the org session journal. Skills, Gateway, and Automations stay hidden.                                                        |
| Host shell       | Electron stays as it is. Tauri replacement is deferred.                                                                                                                                    |

## Consequences

- Cursor's official ACP binary (`agent acp`) is the first launch path, because that spawn is already defined in `packages/clawql-agents`.
- Claude, Codex, and OpenCode are inventoried when their CLIs are on `PATH`. This slice does not start them until an ACP argument contract is confirmed in this repository.
- Parked permission approval in Agent Chat does not yet use the passkey challenge used for mandate changes. That is a follow-on.
- Review parking does not collapse code-diff review into mandate Review.
