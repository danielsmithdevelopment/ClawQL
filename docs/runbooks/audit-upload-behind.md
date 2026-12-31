# Runbook: Remote Audit Copy Behind

## Alerts Covered

- `ClawQLAuditUploadBehind` (`severity: warning`)

## Symptoms

- `clawql_audit_upload_oldest_seconds` is above 300, or `clawql_audit_upload_waiting` keeps growing.
- The gateway log says `[clawql-audit] upload to the remote store failed`, at most once a minute.
- The detailed health answer shows `worm.uploads` with `waiting`, `oldestAt` and `lastFailure`.

Entries are saved in the local WORM store (Postgres or SQLite) and wait in its `worm_outbox` table. Nothing is lost while that store is intact. Until the upload works, these entries have no copy in the bucket.

**In the regulated profile, tool calls are refused while the bucket is down.** A tool call runs only if its entry is in the local store and in the bucket within 5 seconds. The same applies with `CLAWQL_WORM_REQUIRED=1` and `CLAWQL_WORM_REMOTE_WAIT=1` together. The agent gets the answer "This call did not run because its audit entry could not be saved". The WORM entries of such a call say `requested` and then `refused`.

Other audited actions, such as approvals, and the start of the gateway also wait for the upload. With the default tries that takes up to about 51 seconds per entry while the bucket refuses uploads, and up to about 2.5 minutes while it accepts them and never answers, because each try ends after 10 seconds.

With only `CLAWQL_WORM_REMOTE_WAIT=1`, tool calls run after at most 5 seconds of waiting. Their record is reported as unsaved, although it can be in the local store.

## Triage

1. Read `worm.uploads.lastFailure.reason` in the detailed health answer.
2. Check that the bucket answers from the cluster: endpoint, credentials, network egress on TCP `443`.
3. Check the permissions: `s3:PutObject`, `s3:PutObjectRetention` with Object Lock, and `s3:GetObject`. The last one is needed when two servers send the same entry.
4. If newer entries arrive but the same old ones keep waiting, the bucket refuses those entries. Newer ones still get through, and the old ones are tried again every few seconds.
5. If there is no failure and the number still grows, more entries arrive than the bucket takes.

## Recovery

- Fix the cause. The gateway tries again every 2 seconds, so no restart is needed.
- Do not delete rows from `worm_outbox`. They are the only record of what the bucket does not have yet.
- Do not remove the local database or volume before `clawql_audit_upload_waiting` is 0.

## Verification

1. `clawql_audit_upload_waiting` returns to about 0.
2. The gateway log says `uploads to the remote store work again`.
