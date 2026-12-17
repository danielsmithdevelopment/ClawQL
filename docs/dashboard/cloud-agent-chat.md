# Cloud Agent Chat

Managed Cloud shows Agent Chat at `/agent-chat`. This is a ClawQL console surface. It is not the self-hosted OpenClaw chat panel.

## What a person sees

- A provider and model picker before send. The thread, the session list, and each agent reply stay labeled with that choice.
- A thread list for the current organization.
- A composer that starts or continues a session.
- Approval required on every coding-agent session. Tool permission requests wait for a person.
- Review lists a parked permission. Allow once or Reject from Agent Chat or Review.
- When a local model server is running on this machine, **Local model** is a provider. The console sends the thread to that server and stores the reply.

## What the server does

1. Stores the session in the org journal (`Dashboard/agent-sessions.json`, under `orgs/<orgId>/` in multi-tenant mode).
2. Looks for official coding-agent CLIs on `PATH`. It does not read credential files.
3. Starts `agent acp` only when that official binary exists and the person chose Cursor.
4. If the chosen provider cannot run, the send is refused with the reason. It does not make up an answer.
5. If Local model is chosen and a loopback model server is up, the console sends the thread there and stores the model's reply.
6. Answers an unanswered permission request with reject.

Sessions (`/sessions`) reads the same journal.

## Not in this slice

Claude, Codex, and OpenCode CLIs are detected when present. This console does not start them until their ACP launch arguments are confirmed in this repository.

Self-hosted dashboard chat is documented in [`agent-chat.md`](./agent-chat.md).
