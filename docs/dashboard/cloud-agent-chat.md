# Cloud Agent Chat

Managed Cloud shows Agent Chat at `/agent-chat`. This is a ClawQL console surface. It is not the self-hosted OpenClaw chat panel.

## What a person sees

- A thread list for the current organization.
- A composer that starts or continues a session.
- Approval required on every session. Tool permission requests wait for a person.
- Review lists a parked permission. Allow once or Reject from Agent Chat or Review.

## What the server does

1. Stores the session in the org journal (`Dashboard/agent-sessions.json`, under `orgs/<orgId>/` in multi-tenant mode).
2. Looks for official coding-agent CLIs on `PATH`. It does not read credential files.
3. Starts `agent acp` only when that official binary exists.
4. If the binary is missing, records a blocked session and says so. It does not make up an answer.
5. Answers an unanswered permission request with reject.

Sessions (`/sessions`) reads the same journal.

## Not in this slice

Claude, Codex, and OpenCode CLIs are detected when present. This console does not start them until their ACP launch arguments are confirmed in this repository.

Self-hosted dashboard chat is documented in [`agent-chat.md`](./agent-chat.md).
