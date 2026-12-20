# ADR 0025: Copying open-source Agent Chat code requires a named notice

- Status: Accepted
- Date: 2026-12-19
- Related: [ADR 0020](./0020-cloud-agent-chat-harvest.md), [never-build list](../release/cloud-agent-chat-never-build.md)

## Context

ADR 0020 says no third-party cockpit source is copied in that change, and that a later ADR must name files, commit, and notices before any MIT file is lifted. Forking another product's repository is out of scope. Copying open-source files is allowed when the license permits it and the notice is retained.

Orca is MIT. Herdr is Apache-2.0. A lawful attribution header names the project. The Agent Chat privacy guard currently fails any Agent Chat source that matches those project names, including inside a license header.

## Decision

- No repository is forked.
- A copied file keeps its license header and copyright notice.
- Before the first copied file lands, a further ADR names each source file, the upstream commit SHA, and the notice text.
- The privacy guard allows the project-name patterns only inside a marked license or attribution header. The same patterns still fail everywhere else.
- `Full access` and credential-file paths stay refused everywhere, including inside headers.

## Consequences

This ADR does not itself copy any file. Until a later ADR names files and a commit, Agent Chat source stays original ClawQL code.
