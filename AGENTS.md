# Agent guide (coding in this repository)

For Cursor/Codex agents in this monorepo. MCP clients behind an enterprise JWT/ATR proxy: [`docs/mcp/agent-behavior-behind-proxy.md`](docs/mcp/agent-behavior-behind-proxy.md).

## Checks (prefer these over memorizing)

```bash
npm run lint && npm run format:check && npm test
npm run check:effect-every-package
npm run check:agent-claims
npm run check:customer-facing-wording
npm run check:skills-mirror
```

Edit **`docs/`** sources; docs site content lives under **`apps/docs-astro/src/content/docs/`**. Product skills for users' agents live in **`skills/product/`** (mirrored to `apps/docs-astro/public/.well-known/agent-skills/`); do not delete that tree when pruning `.cursor/skills`. Forced Promise edges stay thin `run*Effect` façades — see [`.cursor/rules/effect-ts-everywhere.mdc`](.cursor/rules/effect-ts-everywhere.mdc).

## Rules no check can fully enforce

When writing marketing/docs/UI copy (or agent tooling that touches credentials):

- **IDP** = intelligent document processing only; spell out **identity provider** instead of **IdP** next to IDP.
- Never name the ontology product publicly — say **ClawQL's ontology layer** / **ClawQL's graph** (CI also hashes tokens so the name need not appear in this file).
- Claims only from **measured or shipped** evidence; no competitor jabs; quarantined benchmarks are never current.
- A UI surface may only display a **decision that something actually decided**; show absence / outside-gateway / heuristic rather than a synthetic default. Never claim governance the system does not enforce.
- Do not claim a parked Agent Chat turn **survives restart** unqualified: journal-backed approval is decision durability; continuing the coding agent after a console process death needs a remote runner (Track D).
- Local WORM is on by default; remote Object Lock defaults on Cloud paid + regulated; Panguard fail-closed is opt-in — say so accurately.
- MCP **`audit`** is the agent's **view** over WORM; **`clear`** clears only that view.
- **No telemetry** when self-hosted; never call pseudonymous data anonymous.
- **Never read another application's credential files** (security rule for coding agents — no CI substitute).
- No **production deployments** without evidence (also machine-checked).

## Git

No direct `main` push without explicit same-message consent; merge only after `gh pr checks` is green (not `--auto` alone).
