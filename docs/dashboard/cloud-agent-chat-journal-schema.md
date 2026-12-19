# Cloud Agent Chat journal schema

Durable path: `Dashboard/agent-sessions.json` (multi-tenant: `orgs/<orgId>/Dashboard/agent-sessions.json`).

## Versioning

| Version | Notes                                                                                                                                                                                                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | Harvest slice. Session status used `running` / `ended`. Activity rows had id, kind, title, detail, at only.                                                                                                                              |
| 2       | Shared fields for governance, audit, checkpoints, and attention. Status enum is `working` \| `waiting_approval` \| `blocked` \| `done` \| `idle`. On load, `running` → `working` and `ended` → `done`. Writers always persist version 2. |

## Session

| Field                                                                                                                                                                                                | Type                                 | Owner track                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------- |
| `status`                                                                                                                                                                                             | enum above                           | E (labels / sort); others set lifecycle                                           |
| `pendingPermission`                                                                                                                                                                                  | object or null                       | B                                                                                 |
| `pendingPermission.argumentDigest`                                                                                                                                                                   | string \| null                       | B2                                                                                |
| `pendingPermission.argumentsJson`                                                                                                                                                                    | string \| null                       | B2                                                                                |
| `pendingPermission.decision`                                                                                                                                                                         | allow-once \| reject-once \| null    | B1                                                                                |
| `pendingPermission.decidedBy` / `decidedAt`                                                                                                                                                          | string \| null                       | B4                                                                                |
| `pendingPermission.wormEntryId`                                                                                                                                                                      | string \| null                       | B4                                                                                |
| `lastPermissionDecision`                                                                                                                                                                             | object \| null                       | B1 (after pending cleared)                                                        |
| `checkpointRef`                                                                                                                                                                                      | string \| null                       | C1 (session tip)                                                                  |
| `runnerKind`                                                                                                                                                                                         | `remote` \| `local_fallback` \| null | D2 (host ownership)                                                               |
| `hostLabel`                                                                                                                                                                                          | string \| null                       | D2 (thread header badge)                                                          |
| `repository`                                                                                                                                                                                         | object \| null                       | ADR 0021 (clone binding)                                                          |
| `repository.fullName` / `owner` / `name`                                                                                                                                                             | string                               | ADR 0021                                                                          |
| `repository.ref` / `cloneUrl`                                                                                                                                                                        | string                               | ADR 0021 (non-credential HTTPS or file)                                           |
| `repository.headSha` / `provisionedAt`                                                                                                                                                               | string \| null                       | ADR 0021 (after local_fallback clone)                                             |
| `activity[]`                                                                                                                                                                                         | work-log events                      | A / C                                                                             |
| `changes[].kind`                                                                                                                                                                                     | `text` \| `binary` \| `too_large`    | C2                                                                                |
| `changes[].renamedFrom`                                                                                                                                                                              | string \| null                       | C2                                                                                |
| `changes[].authoredBy`                                                                                                                                                                               | `agent` \| `person` \| null          | C2                                                                                |
| `changes[].status`                                                                                                                                                                                   | includes `renamed`                   | C2                                                                                |
| `archivedAt`                                                                                                                                                                                         | string \| null                       | S1 (soft-archive; hidden from default list)                                       |
| `deletedAt`                                                                                                                                                                                          | string \| null                       | S1 (soft-delete; excluded from list + get)                                        |
| `lastCommandResult`                                                                                                                                                                                  | object \| null                       | Setup, check, or shell. `passed` is true only when `exitCode` is 0 and no signal. |
| `previewUrl`                                                                                                                                                                                         | string \| null                       | Legacy typed URL. The Browser pane does not use it.                               |
| `lastBrowserCapture` / `browserCaptures[]`                                                                                                                                                           | object / array                       | Hosted-browser visual reply: URL, selector, HTML, computed CSS, cropped PNG       |
| `handoffFromSessionId`                                                                                                                                                                               | string \| null                       | Source thread when a person copied it to choose another agent                     |
| Missing `archivedAt` / `deletedAt` on load normalize to `null`. List defaults hide archived and deleted; `?includeArchived=1` returns archived rows. Soft-delete does not wipe journal or WORM rows. |

## Activity event (work-log row)

Nullable fields default to `null` so tracks write only their own keys.

| Field            | Type                                                                        | Owner track |
| ---------------- | --------------------------------------------------------------------------- | ----------- |
| `policyDecision` | `{ outcome: allowed \| parked \| blocked, ruleId: string \| null }` \| null | A1          |
| `taintLabels`    | `string[]` \| null                                                          | A3          |
| `wormEntryId`    | string \| null                                                              | A2 / B4     |
| `checkpointRef`  | string \| null                                                              | C1          |

## Migration

Load accepts version 1 or 2. Version 1 files are normalized in memory and rewritten as version 2 on the next mutate. Empty / missing files start as version 2.
