# S4 — providers cold start

Optimization-campaign companion to **D1** (derived GraphQL out of git +
digest-pinned `clawql-providers` lock).

## Measure

```bash
npm run build
npm run benchmark:s4-providers-cold-start
```

Writes `results-local.json` with `loadSpec()` wall times for packs:

| Arm       | Selection                 |
| --------- | ------------------------- |
| `empty`   | no `CLAWQL_PROVIDER`      |
| `github`  | `CLAWQL_PROVIDER=github`  |
| `default` | `CLAWQL_PROVIDER=default` |

`CLAWQL_BUNDLED_OFFLINE=1` so missing derived GraphQL never hits the network.

## Name collision

Pass-2 **S4** `tenantScopedSessionId` is unrelated. This board is **providers
cold start** only.
