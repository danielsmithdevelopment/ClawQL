# Agent guide (coding in this repository)

For Cursor/Codex agents in this monorepo. Proxy clients: [`docs/mcp/agent-behavior-behind-proxy.md`](docs/mcp/agent-behavior-behind-proxy.md).

## Checks

```bash
npm run lint && npm run format:check && npm test
npm run check:effect-every-package
npm run check:agent-claims
npm run check:skills-mirror
```

Forced Promise edges stay thin `run*Effect` façades. Judgment: [`.cursor/rules/effect-ts-everywhere.mdc`](.cursor/rules/effect-ts-everywhere.mdc).

## Claim judgment (not fully regexable)

- **IDP** = intelligent document processing only; spell out identity provider instead of IdP next to IDP.
- Never name the ontology product publicly — **ClawQL's ontology layer** / **ClawQL's graph**.
- Claims only from measured/shipped evidence; no competitor jabs; quarantined benchmarks are not current.
- Local WORM on by default; remote Object Lock on Cloud paid + regulated; Panguard fail-closed opt-in.
- MCP **`audit`** is the agent's WORM **view**; **`clear`** clears only that view.
- No self-hosted telemetry; never call pseudonymous data anonymous; never read other apps' credentials.

## Git

No direct `main` push without explicit same-message consent; merge only after `gh pr checks` is green.
