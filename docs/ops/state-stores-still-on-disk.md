# Stores that still stay on disk

Postgres mode (`CLAWQL_STATE_DATABASE_URL`) moves allowlisted JSON stores into `clawql_state`. These stay on disk on purpose. Each line names the later step that owns it.

| Store                                                                      | Why it stays on disk                          | Step                                                        |
| -------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| `oauth-pending.json`, `step-up-totp.json`                                  | Short-lived sign-in secrets                   | T29 disk-only secrets                                       |
| `payments.json` and payment secret files                                   | Payment credentials are not JSON state        | T29 disk-only secrets                                       |
| `push-devices.json`                                                        | Device tokens                                 | T29 disk-only secrets                                       |
| `sources.json` and `pending-sources/`                                      | Source specs and approval parks               | T29 disk-only secrets                                       |
| `subscriptions.json`                                                       | Subscription secrets                          | T29 disk-only secrets                                       |
| `money-requests.json`, `repositories.json`, `acp-agents.json`              | Console secrets and launch args               | T29 disk-only secrets                                       |
| `path-map.json`                                                            | Path-map HMAC material                        | T29 disk-only secrets                                       |
| `pending-executions/`, `pending-actions/`, `Dashboard/approve-challenges/` | Parked approvals                              | T29 step 10, hosted mode uses `CLAWQL_PENDING_DATABASE_URL` |
| `Dashboard/agent-checkpoints/`                                             | Checkpoint files inside a workspace           | T29 step 4                                                  |
| `density-bags/`                                                            | Local density cache                           | T29 step 7                                                  |
| `vault/` and notes, originals, `memory.db`                                 | Notes and documents stay on the shared volume | T29 step 7 and step 10                                      |
| Audit log, sign-in log, schedules, API catalog                             | SQLite stores, not the JSON helper            | T29 step 10                                                 |
| Workspace files                                                            | Files inside a workspace stay files           | T29 step 4                                                  |

These also stay on disk, because they belong to one machine or its operator, or sit beside data that is itself on disk. Until December 2026 `state migrate` copied them to Postgres and made the files read-only, although the code only ever used the file. Run `ontologiql state migrate --from-files` again to make them writable. It does not change their contents.

| Store                                                             | Who writes it                                  | Why it stays on disk                                                                                   |
| ----------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `sync.json`, `.clawql/sync-local-hash-cache.v1.json`              | Operator; the sync job on each machine         | Bucket settings, and a cache of this disk's file ids and times. Another machine must not use it        |
| `network/network.json`, `sandbox/config.json`, `verify-last.json` | Operator, with the setup commands              | This machine's network identity and sandbox                                                            |
| `ManagedGateway/gateway.json`                                     | Operator, with the gateway command             | The local gateway process on this machine                                                              |
| `operation-risk.json`, `Payments/accounting-map.json`             | Operator, by hand. The product only reads them | Settings deployed with the machine                                                                     |
| `Payments/audit.meta.json`, `Web/audit.meta.json`                 | The file-based audit log                       | The last entry saved to the `.jsonl` log beside it, used to check that log. The two must move together |
| `Dashboard/chats/`                                                | The self-hosted chat page                      | Message files are beside it, and home sync copies the folder                                           |
| `stripe-prices.clock.json`                                        | The Stripe test-clock tool                     | A scratch file in a temporary home                                                                     |
| `sources/<id>/` specs                                             | The gateway, when a company adds an API source | **Known two-server risk**, see below                                                                   |

## Known two-server risks

- **API source specs** (`sources/<id>/`). A running gateway writes them, and they belong to a company. Their index, `sources.json`, holds secrets and stays on disk, and some specs are YAML, GraphQL, or protobuf files. Moving only the JSON ones would split a source in two. Until the whole source moves, two servers need a shared volume for `sources/`.
- **Payments, web and company audit logs** (`Payments/audit.jsonl`, `Web/audit.jsonl`, and `Dashboard/audit-chain.jsonl` when Postgres state is off). Every append holds a file lock on `<log>.lock`, so processes that share the file take turns. The lock is an SQLite file lock that the operating system releases when a process ends. Two servers on different machines are safe only when their shared volume supports file locks across machines. This was tested on one machine, not on a network volume. A server on a version without this lock can still write out of turn, so update every server that shares the file. Hosted multi-company servers refuse to start with the Postgres payments audit store, because its tables have no company column, and the web audit log has no Postgres store.
- **Connection registry at startup** (`Connections/registry.json`). A single-company install reads the file once, before it can query the database, to choose its default providers. Hosted multi-company servers do not use this step.

## Deletion records

`.clawql/erasure-deny.json` and `.clawql/erasure-tombstones.json` record deleted notes, so an export leaves their content out and sync does not bring them back. In Postgres mode they are rows, one pair per company, changed in one atomic step. A vault outside `CLAWQL_HOME` keeps files.

- They are saved before the note is removed. If they cannot be saved, the delete fails and the note stays, so it can be retried.
- If they cannot be read, an export or a sync stops. A missing file means nothing was deleted; a damaged file or a database failure is an error.
- Records still in an old file are added to the row once. The file stays writable, so a server on the previous version keeps working during a rolling deploy.

`Inference/virtual-keys.json` and `Inference/fallback-chains.json` are on the Postgres allowlist. Their readers now use the shared JSON helper, so Postgres mode reads the row and not an old file.

`Payments/org-credits.json` moves to Postgres as one encrypted row per org (`orgs/<orgId>/Payments/org-credits.json`). Purchase tokens and Checkout session ids use the same AES-GCM scheme as connection secrets. File mode keeps the combined file when `CLAWQL_STATE_DATABASE_URL` is unset.

`Dashboard/agent-sessions.json` moves to Postgres as one encrypted row per thread (`Dashboard/agent-sessions/<sessionId>.json`). Threads are listed from those rows. File mode keeps the combined journal.

`Dashboard/webauthn-credentials.json`, `Dashboard/passkey-recovery.json`, `Dashboard/agent-chat-usage.json`, `Dashboard/console-sessions/<userId>.json`, `Auth/review-evidence.json`, and `Auth/memory-erasure.json` are on the Postgres allowlist and use the shared atomic JSON helper (`readJsonObjectFile` / `updateJsonObject`).

`.clawql-vault-write.lock` and `withWxFileLock` write `{ pid, host, acquiredAt }`, refresh their mtime heartbeat while held, treat any lock older than `staleMs` as dead regardless of PID/hostname (default 15s, wait timeout 25s), and reclaim stale locks atomically via an exclusive `.reclaim.lock` so a crashed or restarted container does not block subsequent writes.

`agents/registry/orgs/<orgId>/instances.json`, `network/registry/orgs/<orgId>/gateways.json`, `Inference/tier-map.json`, `Inference/tier-map.adapters.json`, and `Inference/pipeline.json` are written by a running gateway, so they are rows in Postgres mode.

Running `ontologiql state migrate --from-files` again is safe after the app has used the database. A read-only file was copied by an earlier run, so its rows are left alone, including rows deleted since. A writable file that disagrees with its row still stops the migration.

`npm run check:state-direct-reads` fails when code reaches an allowlisted store with a plain file call. Each accepted exception is listed in the script with its reason.
