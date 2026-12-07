# Product skills (user-facing)

Authoritative SKILL.md packs that ClawQL publishes for **agents using ClawQL over MCP**.

- **Source of truth:** this directory (`skills/product/`)
- **Published mirror:** `apps/docs-astro/public/.well-known/agent-skills/`
- **CI:** `npm run check:skills-mirror` (compares this tree to the mirror)
- **Index build:** `apps/docs-astro/scripts/generate-agent-skills-index.mjs` reads from here

Do **not** put Cursor coding-agent / repo-dev skills here (those belong under `.cursor/skills/` if needed). Ablation or prune of `.cursor/skills` must never delete this tree.
