# S4 — providers cold start

Optimization-campaign companion to **D1** (derived GraphQL out of git +
digest-pinned `clawql-providers` lock).

## Measure

```bash
npm run build -w clawql-api   # or full npm run build
npm run benchmark:s4-providers-cold-start
# optional: S4_SKIP_ALL=1 to skip the all-providers arm
# optional: S4_ROUNDS=5 (default)
```

Each timed sample is a **fresh Node child process**. Writes `results-local.json`
(gitignored); committed smoke baseline is `results-smoke.json`.

| Arm             | Selection                                   |
| --------------- | ------------------------------------------- |
| `empty`         | no provider; `CLAWQL_CATALOG_SQLITE=0`      |
| `github`        | `CLAWQL_PROVIDER=github`; parse             |
| `default`       | `CLAWQL_PROVIDER=default`; parse            |
| `github-db`     | prebuild catalog once, then cold `LOAD=db`  |
| `default-db`    | prebuild catalog once, then cold `LOAD=db`  |
| `all-providers` | full pack parse (skip with `S4_SKIP_ALL=1`) |

`CLAWQL_BUNDLED_OFFLINE=1` so missing derived GraphQL never hits the network.

## Name collision

Pass-2 **S4** `tenantScopedSessionId` is unrelated. This board is **providers
cold start** only.
