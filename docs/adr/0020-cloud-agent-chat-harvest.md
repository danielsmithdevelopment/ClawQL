# ADR 0020: Cloud Agent Chat harvests coding-agent behavior into a different interface

- Status: Accepted
- Date: 2026-12-17
- Related: [ADR 0017 ACP-first adapters](./0017-agent-client-protocol-first-adapters.md), [overnight decisions](../release/cloud-agent-chat-overnight-decisions.md), [never-build list](../release/cloud-agent-chat-never-build.md)

## Context

ClawQL Cloud is the managed console. The October runner work already chose Agent Client Protocol (ADR 0017), worktrees, and thin clients. A November privacy-first plan described a fork of a reference coding cockpit. The product intent recorded on 17 Dec 2026 is narrower: harvest the useful behavior into ClawQL's own interface. That interface is the Agent Chat tab in ClawQL Cloud.

This repository does not contain the enterprise runner. Cloud Agent Chat is a view over that runner when the runner is reachable. Until then, the console keeps an org-scoped session journal and starts only an official coding-agent CLI that is already installed. It does not rebuild the runner inside Next.js.

No third-party cockpit source is copied in this change. A later ADR is required before any MIT file is lifted, and that ADR must name the files, the commit, and the notices.

## Decision

| Topic            | Rule                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Surface          | Managed Cloud gets `/agent-chat`. The self-hosted dashboard chat stays on its current OpenClaw path.                                                                                                                                                                                                                                                                                                          |
| Runner           | The console journals sessions and can start an official CLI over ACP. It does not replace the enterprise runner.                                                                                                                                                                                                                                                                                              |
| Permissions      | A missing ACP permission handler answers `reject-once`. A present person may still choose `allow-once`. Sessions default to approval required. There is no Full access mode in this slice.                                                                                                                                                                                                                    |
| Review           | A parked coding-agent permission appears on Review. Approve or reject writes the journal. Mandate change approvals require a passkey; high-tier Agent Chat allow-once uses the same challenge bound to `argumentDigest`.                                                                                                                                                                                      |
| Missing CLI      | If no official CLI can be started, the session is recorded as blocked with the reason. The console does not make up an agent reply.                                                                                                                                                                                                                                                                           |
| Credentials      | Official CLIs keep their own logins. ClawQL does not read another application's credential files and does not reuse those tokens.                                                                                                                                                                                                                                                                             |
| Cloud vs desktop | Cloud use of Agent Chat does not require the desktop app. The web console is the Cloud client.                                                                                                                                                                                                                                                                                                                |
| Privacy          | The never-build list is the product boundary. A static guard covers the Cloud Agent Chat files. A privacy suite is a release-tag hard gate with **partial** coverage (binary/string scan + decoy path probe; full netns capture across install → launch → multi-agent session → quit remains phased). See [`../release/agent-chat-privacy-suite-results.md`](../release/agent-chat-privacy-suite-results.md). |
| Sessions nav     | `/sessions` returns to launch nav once the live loader reads the org session journal. Skills, Gateway, and Automations stay hidden.                                                                                                                                                                                                                                                                           |
| Host shell       | Electron stays as it is. Tauri replacement is deferred.                                                                                                                                                                                                                                                                                                                                                       |

## Consequences

- Cloud Agent Chat starts each supported coding agent over its official ACP command when that CLI or adapter is installed: Claude Code, Codex, Cursor, OpenCode, Pi, Grok Build, Antigravity, and Gemini CLI.
- An agent that needs its own login fails with that agent's authentication reason. Pi can use the loopback local model when Pi itself lists no model. Cursor and Antigravity stay unavailable until their binaries are installed.
- High-tier Agent Chat `allow-once` uses the same WebAuthn challenge machinery as mandate Review, bound to the parked `argumentDigest` (`kind=agent_chat_permission`).
- Review parking does not collapse code-diff review into mandate Review.
