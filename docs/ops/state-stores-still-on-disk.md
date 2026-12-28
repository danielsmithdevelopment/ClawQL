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

`Inference/virtual-keys.json` and `Inference/fallback-chains.json` are on the Postgres allowlist. Their readers now use the shared JSON helper, so Postgres mode reads the row and not an old file.

`Payments/org-credits.json` moves to Postgres as one encrypted row per org (`orgs/<orgId>/Payments/org-credits.json`). Purchase tokens and Checkout session ids use the same AES-GCM scheme as connection secrets. File mode keeps the combined file when `CLAWQL_STATE_DATABASE_URL` is unset.

`Dashboard/agent-sessions.json` moves to Postgres as one encrypted row per thread (`Dashboard/agent-sessions/<sessionId>.json`). Threads are listed from those rows. File mode keeps the combined journal.

`Dashboard/webauthn-credentials.json`, `Dashboard/passkey-recovery.json`, `Dashboard/agent-chat-usage.json`, `Dashboard/console-sessions/<userId>.json`, `Auth/review-evidence.json`, and `Auth/memory-erasure.json` are on the Postgres allowlist and use the shared atomic JSON helper (`readJsonObjectFile` / `updateJsonObject`).

`.clawql-vault-write.lock` and `withWxFileLock` write `{ pid, host, acquiredAt }`, refresh their mtime heartbeat while held, treat any lock older than `staleMs` as dead regardless of PID/hostname (default 15s, wait timeout 25s), and reclaim stale locks atomically via an exclusive `.reclaim.lock` so a crashed or restarted container does not block subsequent writes.

`npm run check:state-direct-reads` fails when a new direct `readFileSync` or `existsSync` appears for an allowlisted store.
