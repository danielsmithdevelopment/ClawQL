# Cloud Agent Chat

Managed Cloud shows Agent Chat at `/agent-chat`. This is a ClawQL console surface. It is not the self-hosted OpenClaw chat panel.

Journal schema (versioned event fields for parallel tracks): [`cloud-agent-chat-journal-schema.md`](./cloud-agent-chat-journal-schema.md). Console ↔ runner session protocol (Track D1): [`cloud-agent-chat-runner-protocol.md`](./cloud-agent-chat-runner-protocol.md). Next work tracks: [`../release/cloud-agent-chat-next-tracks.md`](../release/cloud-agent-chat-next-tracks.md).

## What a person sees

- A thread workspace: thread list, transcript with a work log, and a changes panel for files the turn wrote in that thread's workspace.
- The transcript uses the dashboard chat pieces: message rows, a scrolling transcript, reasoning and tool traces, and a queue for follow-ups that wait while a turn is running.
- The composer owns the provider and model menus. A follow-up stays on that thread's provider unless a person chooses Change agent.
- Permission requests appear as a confirmation row with Allow once and Reject.
- The changes panel lists the workspace files and opens each diff in a code block.
- A send during a running turn queues the next message. Stop cancels the running turn.
- The thread, the session list, and each agent reply stay labeled with the provider and model.
- Approval required on every coding-agent session. Tool permission requests wait for a person.
- Review lists a parked permission. Allow once or Reject from Agent Chat or Review.
- When a local model server is running on this machine, **Local model** is a provider. The console sends the thread to that server and stores the reply.
- Claude Code, Codex, Cursor, OpenCode, Pi, Grok Build, Antigravity, and Gemini CLI appear in the picker. An agent is selectable when its official CLI or ACP adapter is installed on the server.

## What the server does

1. Stores the session in the org journal (`Dashboard/agent-sessions.json`, under `orgs/<orgId>/` in multi-tenant mode).
2. Looks for official coding-agent CLIs on `PATH`. It does not read credential files.
3. Starts the chosen coding agent over its official Agent Client Protocol command:
   - Claude Code: `claude-agent-acp`, or `npx -y @agentclientprotocol/claude-agent-acp` when that adapter is not installed
   - Codex: `codex-acp`, or `npx -y @agentclientprotocol/codex-acp`
   - Cursor: `agent acp` or `cursor-agent acp`
   - OpenCode: `opencode acp`
   - Pi: `pi-acp`, which needs `pi` on `PATH`. When Pi reports no model and a loopback local model is running, Cloud Agent Chat writes a Pi `models.json` under the org home and points Pi at that local server. Pi's own login stays in Pi's agent directory when Pi already lists a model.
   - Grok Build: `grok agent stdio`, or `npx -y @xai-official/grok agent stdio`
   - Antigravity: `agy acp`
   - Gemini CLI: `gemini --acp`
4. If the chosen agent is not installed, or cannot start a session, the thread is recorded as blocked with that agent's reason (missing CLI, authentication, or missing API key). It does not make up an answer.
5. If Local model is chosen and a loopback model server is up, the console sends the thread there and stores the model's reply.
6. After a coding-agent session starts, the thread label uses the model the agent reports.
7. Stores assistant message text only. Reasoning chunks stay out of the reply. A Pi version banner that the adapter prints before the answer is not stored as the reply.
8. Answers an unanswered permission request with reject.
9. Each coding agent keeps its own login. When that agent's API key is already in the server environment, Cloud Agent Chat passes the documented key through and asks the agent to use it. The console does not read another application's credential files.

Sessions (`/sessions`) reads the same journal.

## Known limitation — parked permissions

Permission waiters live in the process that started the turn. That is a documentation and operations gap, not a safety gap: the failure mode is a parked turn that dies rather than one that slips through.

- A pending approval does not survive a server restart or a handoff to another Cloud instance.
- When the waiter is gone, the turn resolves as a rejection (`reject-once`), not as a hang waiting for an answer that can never arrive.
- The org session journal keeps the parked permission record, so history stays intact even though that turn cannot resume.

Timeout without a person decision follows the same reject path. An explicit Allow once or Reject from Agent Chat or Review still works while the waiter is alive on that process.

## Governance on the work log (honesty)

Coding-agent tools started over ACP do **not** pass through ClawQL's MCP gateway, so ordinary tool rows have no policy decision. The work log shows **Outside gateway** for those rows. Badges for Allowed, Parked, and Blocked appear only when something actually decided (permission park, person approve/reject, or agent unavailable).

Injection alerts from path-scraped file bodies are labeled **Heuristic** until C18/C19 taint labels are attached on this path. A surface may only display a decision that something actually decided.

## Not claimed

- Cursor and Antigravity stay unavailable until `agent` / `cursor-agent` or `agy` is installed.
- Claude Code, Codex, Grok Build, and Gemini CLI can start here and still need that agent's own login or API key before a model answers.
- Self-hosted dashboard chat is documented in [`agent-chat.md`](./agent-chat.md).
- An "Allowed" badge on an ACP tool call. That call never hit the gateway.
