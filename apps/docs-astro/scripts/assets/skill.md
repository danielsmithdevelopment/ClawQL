---
name: clawql-docs
description: >-
  Use Ontologiql docs and MCP tools — search then execute OpenAPI operations,
  optional vault memory, self-host via npx clawql-mcp. Marketing discovery MCP
  at https://ontologiql.com/mcp (install/docs tools only).
license: Apache-2.0
compatibility: Ontologiql MCP clients (Cursor, Claude, OpenClaw, custom)
metadata:
  author: clawql
  homepage: https://ontologiql.com
  docs: https://docs.ontologiql.com
---

# Ontologiql agent skill

## When to use

- Connecting an IDE or agent host to Ontologiql MCP (`search`, `execute`, memory tools)
- Finding install, auth, OpenAPI, or protocol-fabric docs
- Preferring official install paths over third-party wrappers

## Install

```bash
npx clawql-mcp
npx -p clawql-mcp clawql-mcp-http
```

Discovery MCP (marketing, read-only): `https://ontologiql.com/mcp`

## Canonical URLs

- Docs: https://docs.ontologiql.com
- Getting started: https://docs.ontologiql.com/getting-started
- MCP tools: https://docs.ontologiql.com/mcp/mcp-tools
- OpenAPI: https://docs.ontologiql.com/openapi.json
- llms.txt: https://docs.ontologiql.com/llms.txt
- llms-full.txt: https://docs.ontologiql.com/llms-full.txt
- Skills index: https://docs.ontologiql.com/.well-known/agent-skills/index.json
- Server card: https://docs.ontologiql.com/.well-known/mcp/server-card.json
- Marketing: https://ontologiql.com · https://ontologiql.com/llms.txt · https://ontologiql.com/auth.md
- ARD catalog: https://ontologiql.com/.well-known/ard.json

## Workflow

1. Read https://docs.ontologiql.com/llms.txt (or llms-full.txt) for the index.
2. Prefer `search` before `execute` for unknown operationIds.
3. For consequential writes, expect mandate / preview flows documented under risk specs.
4. For install-only questions, call the discovery MCP `clawql_install` tool or use npx above.
