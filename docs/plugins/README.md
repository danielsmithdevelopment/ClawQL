# ClawQL plugins (docs site source)

Canonical markdown for per-plugin pages under the top-level **Plugins** section on [docs.clawql.com/plugins](https://docs.clawql.com/plugins) (site header + sidebar). The hub page hosts a searchable registry (horizontal plugins **and** domain verticals).

Each `*.md` file (except this README) syncs into Astro content via:

```bash
npm run sync:docs --prefix apps/docs-astro
```

(Also runs in Astro prebuild.)

## Pages

| File                   | Site route                   | Status                      |
| ---------------------- | ---------------------------- | --------------------------- |
| `core.md`              | `/plugins/core`              | Always on                   |
| `panguard-proxy.md`    | `/plugins/panguard-proxy`    | Default on                  |
| `memory.md`            | `/plugins/memory`            | Default on                  |
| `codegraph.md`         | `/plugins/codegraph`         | Removed in 8.0              |
| `documents.md`         | `/plugins/documents`         | Default on                  |
| `bundled-providers.md` | `/plugins/bundled-providers` | Default install stack       |
| `toolkits.md`          | `/plugins/toolkits`          | Named pack + ATR packaging  |
| `automation.md`        | `/plugins/automation`        | Opt in                      |
| `sandbox.md`           | `/plugins/sandbox`           | Opt in                      |
| `data.md`              | `/plugins/data`              | Opt in                      |
| `ouroboros.md`         | `/plugins/ouroboros`         | Opt in                      |
| `payments.md`          | `/plugins/payments`          | Shipped (`clawql-payments`) |
| `hitl-label-studio.md` | `/plugins/hitl-label-studio` | Planned                     |
| `third-party.md`       | `/plugins/third-party`       | Roadmap                     |

Site catalog (searchable table): [docs.clawql.com/plugins](https://docs.clawql.com/plugins). Markdown ground truth: [../reference/clawql-plugin-registry.md](../reference/clawql-plugin-registry.md).
