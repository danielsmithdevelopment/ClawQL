# clawql-audit

Tamper-evident audit trail for AI agent deployments, with optional **storage-level WORM** via S3 Object Lock. Standalone — no dependency on `clawql-core`, `clawql-memory`, or other ClawQL packages (only `clawql-merkle` + Effect + AWS SDK / CBOR / QR / RaptorQ; optional `pg`).

**Public docs:** [docs.clawql.com/audit](https://docs.clawql.com/audit) — hash chain, Merkle batch roots, dual-ack replication, and external verification.

## Tamper-evident vs storage WORM

| Configuration                                                                  | What you get                                                                                                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Local sqlite/postgres (+ hash chain, dual-write)                               | **Tamper-evident** durable audit. An admin who controls the DB can still alter bytes; the hash chain would detect it after the fact. |
| Remote S3/MinIO **without** Object Lock                                        | Create-once tip via `IfNoneMatch: *` + dual-ack. Still not storage WORM.                                                             |
| Remote S3/MinIO **with Object Lock** (`CLAWQL_WORM_S3_OBJECT_LOCK=compliance`) | **WORM retention**: locked versions cannot be deleted or altered until retention expires (verified by tests).                        |

Object Lock requires a versioned bucket created with lock enabled. A PUT to an existing key creates a **new version**; the locked version stays. Plain `DeleteObject` adds a delete marker; `DeleteObject(VersionId=…)` on a locked version is refused.

**Providers:** Amazon S3 and MinIO support the S3 Object Lock API (CI verifies against LocalStack S3). **Cloudflare R2 does not** — use R2’s own bucket-lock controls separately, or set `CLAWQL_WORM_S3_OBJECT_LOCK=0` for R2 remotes.

**Privacy:** Prefer hashes / references in audit payloads (especially healthcare). Write-once retention can conflict with erasure duties if raw personal data is stored in the trail.

## Capabilities

- Hash-chained append (`sealHashChainRecord`) — **CBOR** hash dialect by default (RFC 8949 canonical); legacy JSON via `chainMetadata`
- Spec addition: [`docs/audit/clawql-audit-cbor-serialization-v0.1.md`](../../docs/audit/clawql-audit-cbor-serialization-v0.1.md)
- Dual-ack local + remote (SQLite/`node:sqlite`, Postgres, or memory + S3/R2)
- Optional S3/MinIO Object Lock (COMPLIANCE / GOVERNANCE) with Content-MD5 on PutObject
- Outbox drain on startup + optional background reconciler
- Periodic Merkle batch roots (handoff for multi-chain anchoring)
- Query, verify, JSON/CSV/QR export
- Optional HTTP REST API (`Authorization: ApiKey …`)

## Quick start

```typescript
import { WORMAuditTrail, MemoryBackend } from "clawql-audit";

const worm = await WORMAuditTrail.create({
  local: new MemoryBackend(),
  remote: new MemoryBackend(),
});

await worm.append({
  type: "SESSION_START",
  timestamp: new Date().toISOString(),
  sessionId: "sess_demo",
  agentName: "langchain-sql-agent",
});

console.log(await worm.verify()); // { valid: true }
await worm.stop();
```

## HTTP

```typescript
const worm = await WORMAuditTrail.create({
  local: new SQLiteBackend({ path: "./audit.db" }),
  remote: new S3Backend({ bucket: "agent-audit-trail" /* … */ }),
  httpPort: 8787,
  apiKey: process.env.CLAWQL_AUDIT_API_KEY!,
});
```

Routes: `POST/GET /entries`, `GET /entries/:id`, `GET /chain/verify`, `GET /chain/latest`, `POST /export/qr` (keys from env only).

## QR air-gap export

Set `CLAWQL_AUDIT_QR_ENCRYPTION_KEY` and `CLAWQL_AUDIT_QR_HMAC_KEY` (32-byte hex each). Pipeline: CBOR → RaptorQ → ChaCha20-Poly1305 → HMAC-SHA256 → QR ECC M.

## Env (process host)

Set `CLAWQL_WORM_ENABLED=1` to boot a process-scoped trail. Callers dual-write via `appendProcessWormEffect` / sink helpers:

| Variable                                     | Role                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------- |
| `CLAWQL_WORM_LOCAL`                          | `memory` \| `sqlite` \| `postgres`                                      |
| `CLAWQL_WORM_SQLITE_PATH`                    | SQLite file (implies local=sqlite when unset)                           |
| `CLAWQL_WORM_POSTGRES_URL`                   | Postgres DSN                                                            |
| `CLAWQL_WORM_REMOTE`                         | `memory` \| `s3`                                                        |
| `CLAWQL_WORM_S3_BUCKET` / `_ENDPOINT` / `_…` | S3/MinIO/R2 remote (`_FORCE_PATH_STYLE=1` for MinIO)                    |
| `CLAWQL_WORM_S3_OBJECT_LOCK`                 | `compliance` \| `governance` \| `0` (R2: use `0`)                       |
| `CLAWQL_WORM_S3_OBJECT_LOCK_DAYS`            | Retention days (default `365`; S3 minimum `1`)                          |
| `CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK`          | `1` = fail boot unless bucket Object Lock is Enabled                    |
| `CLAWQL_WORM_SESSION_ID`                     | Default `sessionId` on append                                           |
| `CLAWQL_WORM_REMOTE_WAIT`                    | `1` = an append waits for the S3 copy. Always on in the regulated tier  |
| `CLAWQL_WORM_RECONCILE_MS`                   | Outbox drain interval (`0` disables)                                    |
| `CLAWQL_WORM_TEE`                            | `1` = ECDSA P-256 `teeSignature` on append                              |
| `CLAWQL_WORM_TEE_PLATFORM`                   | `simulated` (default); `sev-snp`/`tdx` need clawql-tee hardware adapter |
| `CLAWQL_WORM_TEE_PRIVATE_KEY_PEM` / `_PATH`  | Optional PEM pair; ephemeral if omitted (simulated only)                |
| `CLAWQL_WORM_TEE_PUBLIC_KEY_PEM` / `_PATH`   | Public half of TEE signing key                                          |

### When an entry has its remote copy

With `CLAWQL_WORM_REMOTE=s3`, an append returns once the entry and its place in the outbox are saved locally. The outbox uploads it in the background, usually right away.

- **The process or server stops before the upload.** The entry is in the local store. The next start uploads it.
- **The local store itself is lost before the upload.** The entries that were still waiting are gone. `waiting` in the upload status is that number.
- **The bucket is down.** Entries wait in the outbox and are tried again every `CLAWQL_WORM_RECONCILE_MS`.

With `CLAWQL_WORM_REMOTE_WAIT=1`, and always with `CLAWQL_TIER=regulated`, an append returns only after the upload, or after the last of its tries failed. In that case the entry is saved locally and `backendAcks` contains only `local`.

### Tool calls when entries are required

With `CLAWQL_TIER=regulated` or `CLAWQL_WORM_REQUIRED=1`, the gateway refuses a tool call when its entry cannot be saved within 5 seconds. If appends wait for the remote copy, as they always do in the regulated profile, the copy has to be there within the same 5 seconds. While the bucket is down or too slow, tool calls are refused.

A saved entry cannot be changed, so the first entry of a call does not say yet that it was allowed:

| Entry               | `decision`  | Meaning                                                              |
| ------------------- | ----------- | -------------------------------------------------------------------- |
| `TOOL_CALL_ATTEMPT` | `requested` | Every check passed. The call runs only if this entry is saved.       |
| `TOOL_CALL_RESULT`  | `allowed`   | The call ran. `ok` says whether it worked.                           |
| `TOOL_CALL_RESULT`  | `refused`   | The call did not run, because its first entry was not saved in time. |

A `requested` entry without a result means that the result could not be saved, for example because the process was killed. The call may have run. Calls that a check refuses, or that wait for approval, have one entry with `refused` or `held`.

Without required entries, a tool call always runs, and its first entry says `allowed`.

An operator sees the state in `worm.uploads` of the detailed health answer, in the metrics `clawql_audit_upload_waiting` and `clawql_audit_upload_oldest_seconds`, in the alert `ClawQLAuditUploadBehind`, and in the server log. See [the runbook](../../docs/runbooks/audit-upload-behind.md).

Host boots via `bootProcessWormFromEnv` / `ensureProcessWormHostBooted` (MCP). Auth injects `createAuthEventWormSink()`; memory uses `createMemoryWormSink()` + `registerMemoryWormSink`.

## Effect API

Prefer `makeWORMAuditTrailLayer` / `WORMAuditTrailService` inside ClawQL. The `WORMAuditTrail` class is a thin host façade.

## Phase 3 TEE (simulated)

ECDSA P-256 signatures over entry content hashes (`teeSignature`, excluded from hash body). Software simulated keys ship in-package; verify with `verifyTEESignature`. Hardware attestation (SEV-SNP / TDX) is a `clawql-tee` follow-up.

```typescript
import { WORMAuditTrail, MemoryBackend, createSimulatedTeeSigner } from "clawql-audit";
import { Effect } from "effect";

const tee = await Effect.runPromise(createSimulatedTeeSigner());
const worm = await WORMAuditTrail.create({
  local: new MemoryBackend(),
  remote: new MemoryBackend(),
  tee,
});
```

## Not this package

The MCP `audit` tool ring buffer is ephemeral operator breadcrumbs — a different product surface.
