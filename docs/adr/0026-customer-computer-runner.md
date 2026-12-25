# ADR 0026: A customer's computer runs code; hosted servers never do

- Status: Accepted
- Date: 2026-12-24
- Related: [ADR 0020](./0020-cloud-agent-chat-harvest.md), [ADR 0024](./0024-agent-chat-hosted-browser-on-runner.md), [launch task T07](../release/ontologiql-launch-tasks.md)

## Context

Hosted Ontologiql servers must never run customer code. T01 already blocks shell, coding agents, and related execution on those servers. Customers still need a computer that can run coding agents, rewind, files, terminal, and preview. That computer is a **runner**: the Ontologiql program on the customer's own machine.

A runner belongs to one person in one org. Sharing the computer for model and document work is a later decision (T26) and stays off until the owner turns it on. This record does not add sharing.

## Decision

Hosted servers never run code. The console stays a view. Execution happens only on a paired runner.

Runners connect **outward**. The customer's computer opens HTTPS to Ontologiql Cloud. The cloud does not dial the customer's machine, and the runner does not listen for inbound connections.

Ownership:

- A runner belongs to **one person in one org**, who manages it.
- Only that person can run **coding agents** on it.
- Org admins can see that it exists (label, owner, last seen) and disconnect it.
- Org admins cannot start a coding agent on someone else's computer.
- Sharing stays off in this slice.

Pairing:

- A member clicks "Connect a computer", copies one command, and runs it.
- The server stores only SHA-256 hashes of pairing codes and runner tokens.
- Pairing codes work once and expire after 10 minutes.
- The org part of a code or token only selects which store to open. The hash is checked with `timingSafeEqual`.
- Failed pairing always returns the same 401 body, whether the code is wrong, expired, used, or names an unknown org.
- The audit log records issue, pair, rename, and revoke without the code or the token.

When a member is removed, or an org is deleted, that member's runners (or every runner in the org) are revoked.

## Consequences

Agent Chat setup lists the person's computers, shows online or last seen, and updates when a computer connects. Disconnecting a runner revokes its token. Later tasks add the long-poll channel (T08) and the `ontologiql runner` program (T09) on top of this pairing record.

The long-poll channel answers 401 for a bad or revoked token. A storage failure answers 503. The runner retries on 503 and does not treat that answer as a disconnect.
