----------------------------- MODULE MemoryErase -----------------------------
(***************************************************************************)
(* Single-note memory erase vs live-store title/path residual (CX6).       *)
(*                                                                         *)
(* Maps to packages/clawql-memory/src/erase/erase.ts:                      *)
(*   eraseUnderVaultLock — ordered purge of MemoryEraseStores              *)
(*   MEMORY_RETRACTED via emitMemoryWormEventEffect (pathId + hash only)   *)
(*                                                                         *)
(* Live stores that must lose recoverable title/path before finalize:      *)
(*   vault, memoryDb, pgvector, ontology, cryptoKey, pathMap,              *)
(*   okfLog, indexPage                                                     *)
(*                                                                         *)
(* WeakUnsafeErase = TRUE enables skip-catalog / worm-with-title oracles   *)
(* — TLC must violate Safety.                                              *)
(***************************************************************************)

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  WeakUnsafeErase,  \* BOOLEAN — TRUE = buggy finalize / skip catalog
  MaxCrashes        \* bound crash/retry mid-erase

Stores == {"vault", "memoryDb", "pgvector", "ontology",
           "cryptoKey", "pathMap", "okfLog", "indexPage"}

\* Total order matching eraseUnderVaultLock.
StoreOrder == <<"vault", "cryptoKey", "pathMap", "memoryDb",
                "pgvector", "ontology", "okfLog", "indexPage">>

VARIABLES
  present,            \* [store |-> BOOLEAN] title/path recoverable in live store
  pathReadableInMap,  \* path-map still has readable vault path
  wormWritten,        \* count of MEMORY_RETRACTED appends
  incompleteCatalog,  \* DD5 — catalog scrub failed but primary stores gone
  crashes,
  status              \* "open" | "completed" | "failed"

TypeOK ==
  /\ present \in [Stores -> BOOLEAN]
  /\ pathReadableInMap \in BOOLEAN
  /\ wormWritten \in Nat
  /\ incompleteCatalog \in BOOLEAN
  /\ crashes \in 0..MaxCrashes
  /\ status \in {"open", "completed", "failed"}

Init ==
  /\ present = [s \in Stores |-> TRUE]
  /\ pathReadableInMap = TRUE
  /\ wormWritten = 0
  /\ incompleteCatalog = FALSE
  /\ crashes = 0
  /\ status = "open"

AllLiveGone == \A s \in Stores : present[s] = FALSE

IndexOf(s) == CHOOSE i \in DOMAIN StoreOrder : StoreOrder[i] = s

PredecessorsCleared(s) ==
  \A i \in DOMAIN StoreOrder :
    i < IndexOf(s) => present[StoreOrder[i]] = FALSE

\* Purge the next store in lock order (idempotent if already gone).
PurgeNext ==
  /\ status = "open"
  /\ ~AllLiveGone
  /\ \E s \in Stores :
       /\ present[s] = TRUE
       /\ PredecessorsCleared(s)
       /\ present' = [present EXCEPT ![s] = FALSE]
       /\ pathReadableInMap' =
            IF s = "pathMap" THEN FALSE ELSE pathReadableInMap
       /\ UNCHANGED <<wormWritten, incompleteCatalog, crashes, status>>

CrashMidErase ==
  /\ status = "open"
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ UNCHANGED <<present, pathReadableInMap, wormWritten, incompleteCatalog, status>>

\* Target finalize: every live store gone, path-map clear, one WORM, catalog complete.
FinalizeOk ==
  /\ ~WeakUnsafeErase
  /\ status = "open"
  /\ AllLiveGone
  /\ ~pathReadableInMap
  /\ wormWritten' = wormWritten + 1
  /\ incompleteCatalog' = FALSE
  /\ status' = "completed"
  /\ UNCHANGED <<present, pathReadableInMap, crashes>>

ResumeCompleted ==
  /\ status = "completed"
  /\ wormWritten >= 1
  /\ AllLiveGone
  /\ ~pathReadableInMap
  /\ ~incompleteCatalog
  /\ UNCHANGED <<present, pathReadableInMap, wormWritten, incompleteCatalog, crashes, status>>

\* ---- Weak oracles (must break Safety) ----

\* Historical C6: leave okfLog with title, then "complete".
WeakSkipOkfLog ==
  /\ WeakUnsafeErase
  /\ status = "open"
  /\ present["okfLog"] = TRUE
  /\ \A s \in Stores : s # "okfLog" => present[s] = FALSE
  /\ ~pathReadableInMap
  /\ wormWritten' = wormWritten + 1
  /\ status' = "completed"
  /\ incompleteCatalog' = FALSE
  /\ UNCHANGED <<present, pathReadableInMap, crashes>>

\* Leave indexPage with title, then complete.
WeakSkipIndex ==
  /\ WeakUnsafeErase
  /\ status = "open"
  /\ present["indexPage"] = TRUE
  /\ \A s \in Stores : s # "indexPage" => present[s] = FALSE
  /\ ~pathReadableInMap
  /\ wormWritten' = wormWritten + 1
  /\ status' = "completed"
  /\ incompleteCatalog' = FALSE
  /\ UNCHANGED <<present, pathReadableInMap, crashes>>

\* Finalize while path-map still names the note.
WeakPathMapLeft ==
  /\ WeakUnsafeErase
  /\ status = "open"
  /\ AllLiveGone
  /\ pathReadableInMap
  /\ wormWritten' = wormWritten + 1
  /\ status' = "completed"
  /\ incompleteCatalog' = FALSE
  /\ UNCHANGED <<present, pathReadableInMap, crashes>>

\* Mark completed with incompleteCatalog while catalog store still present.
WeakIncompleteWithTitle ==
  /\ WeakUnsafeErase
  /\ status = "open"
  /\ present["okfLog"] = TRUE
  /\ wormWritten' = wormWritten + 1
  /\ incompleteCatalog' = TRUE
  /\ status' = "completed"
  /\ UNCHANGED <<present, pathReadableInMap, crashes>>

Next ==
  \/ PurgeNext
  \/ CrashMidErase
  \/ FinalizeOk
  \/ ResumeCompleted
  \/ WeakSkipOkfLog
  \/ WeakSkipIndex
  \/ WeakPathMapLeft
  \/ WeakIncompleteWithTitle

vars == <<present, pathReadableInMap, wormWritten, incompleteCatalog, crashes, status>>

Spec == Init /\ [][Next]_vars

\* ---- Safety ----

AtMostOneRetract ==
  wormWritten <= 1

WormOnlyAfterLiveGone ==
  wormWritten = 0 \/ (AllLiveGone /\ ~pathReadableInMap)

CompletedImpliesStoresGone ==
  status # "completed"
  \/ ( AllLiveGone
       /\ ~pathReadableInMap
       /\ wormWritten = 1
       /\ ~incompleteCatalog )

Safety ==
  /\ TypeOK
  /\ AtMostOneRetract
  /\ WormOnlyAfterLiveGone
  /\ CompletedImpliesStoresGone

=============================================================================
