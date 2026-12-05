# Deletion models (TLA+)

Two sibling specs live here:

1. **AccountDeletionWorm** — account cascade vs WORM retention
2. **MemoryErase** (CX6) — single-note live-store purge vs title residual

---

## Account deletion vs WORM

`AccountDeletionWorm.tla` — resumable cascade deletion must not erase the audit
trail; GDPR erasure is **cryptographic shred** of vault PII, not WORM delete.

| Config                        | `WeakUnsafeFinalize` | Expect             |
| ----------------------------- | -------------------- | ------------------ |
| `AccountDeletionWorm.cfg`     | `FALSE` (target)     | **PASS**           |
| `AccountDeletionWormWeak.cfg` | `TRUE` (historical)  | **COUNTEREXAMPLE** |

```bash
scripts/formal/run-account-deletion-worm-tlc.sh
```

### Invariants

1. **WormOnlyAfterSystems** — `ACCOUNT_DELETED` only after keys→org→stripe→vault→supabase
2. **AtMostOneAccountDeleted** — one append, even across resume
3. **WormNeverErased** — once written, the entry stays retained
4. **CompletedImpliesErasureAndWorm** — completed ⇒ vault shred + identity gone + one retained WORM

### Mapping

| Spec                         | Code                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------- |
| Steps 1..5                   | `ACCOUNT_DELETION_STEPS` in `account-deletion-job-store.ts`                       |
| `RunNextStep` / `CrashRetry` | `runJob` + durable job store                                                      |
| Job/step status graph        | `account-deletion-transition.ts` (Start/Fail/Resume/Complete; Complete/Skip/Fail) |
| TLA `open`                   | job `pending` \| `in_progress` (Effect refinement)                                |
| Vault step (`s=4`)           | `eraseAuthorizedEffect` / crypto-shred                                            |
| `FinalizeAtomic`             | `finalize` → `Complete` → `buildAccountDeletedEntry` once                         |
| `ResumeCompleted`            | `runJob` early return when `completed` + `wormWritten`                            |
| Weak\*                       | early WORM, WORM erase, or complete with PII still readable                       |

Service: `packages/clawql-payments/src/provisioning/account-deletion-service.ts`  
Transitions: `packages/clawql-payments/src/provisioning/account-deletion-transition.ts`  
Spec: `docs/specs/auth/supabase-managed-signup-v0.1.md` (§ Account deletion)

---

## Memory erase (CX6)

`MemoryErase.tla` — after a completed single-note erase, no live store may still
carry a recoverable title/path; `MEMORY_RETRACTED` is at most once and only after
live stores are clear. DD6 git/bucket history of `log.md`/`index.md` is out of
model (documented caveat).

| Config                | `WeakUnsafeErase`      | Expect             |
| --------------------- | ---------------------- | ------------------ |
| `MemoryErase.cfg`     | `FALSE` (target)       | **PASS**           |
| `MemoryEraseWeak.cfg` | `TRUE` (historical C6) | **COUNTEREXAMPLE** |

```bash
scripts/formal/run-memory-erase-tlc.sh
```

### Invariants

1. **AtMostOneRetract** — at most one `MEMORY_RETRACTED`
2. **WormOnlyAfterLiveGone** — WORM only after all live stores + path-map are clear
3. **CompletedImpliesStoresGone** — completed ⇒ all stores gone, path-map clear, catalog complete

### Mapping

| Spec                          | Code                                                             |
| ----------------------------- | ---------------------------------------------------------------- |
| `Stores` / `StoreOrder`       | `MemoryEraseStores` + `eraseUnderVaultLock` order                |
| `PurgeNext` / `CrashMidErase` | vault lock purge + resume                                        |
| `FinalizeOk`                  | successful erase + WORM retract                                  |
| Weak\*                        | skip `okfLog`/`indexPage`, leave path-map, incomplete-with-title |

Implementation: `packages/clawql-memory/src/erase/erase.ts`  
Property: `erase.store-enumeration.property.test.ts`
(`packages/clawql-memory/src/testing/memory-title-recoverable.ts`)
