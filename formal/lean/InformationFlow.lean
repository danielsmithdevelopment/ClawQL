/-
  ClawQL information-flow kernel (Lean oracle) — ADR 0015.

  Two theorems:
  (1) labels only grow within a session (`accumulateLabels` is monotonic)
  (2) a write is allowed only if the combined label may flow to its destination
      (`writeAllowed` = `mayFlow`)

  Mirrors (empty-config core + first-party family):
    packages/clawql-api/src/ifc/labels.ts `mayFlow`
  Differential tests:
    packages/clawql-api/src/ifc/information-flow.differential.test.ts
  TS oracle:
    packages/clawql-api/src/ifc/information-flow-oracle.ts

  CI: `scripts/formal/check-lean-no-sorry.sh` fails on `sorry` / `admit`.
  Full `lake build` lands when the lakefile is added (same gating as ApprovalPolicy).

  Note: production also derives first-party membership from the native-tool
  registry (not only the `source:clawql-*` prefix). Custom sources cannot
  register reserved ids (`assertSafeSourceId`). The Lean family rule models
  the intended prefix family; the differential suite samples registry labels
  plus third-party labels so production and Lean stay in lockstep.
-/

namespace ClawQL.InformationFlow

/-- Opaque sensitivity / provenance tag (e.g. `source:github`, `public`). -/
abbrev Label := String

def PUBLIC : Label := "public"

/-- Membership (computational). -/
def mem (x : Label) : List Label → Bool
  | [] => false
  | y :: ys => decide (x = y) || mem x ys

/-- Session accumulate: union that never drops prior labels. -/
def accumulateLabels (acc : List Label) : List Label → List Label
  | [] => acc
  | n :: ns =>
    if mem n acc then accumulateLabels acc ns
    else accumulateLabels (acc ++ [n]) ns

theorem mem_append_right (l n : Label) (acc : List Label)
    (h : mem l acc = true) : mem l (acc ++ [n]) = true := by
  induction acc with
  | nil =>
    simp [mem] at h
  | cons y ys ih =>
    simp only [mem, List.cons_append] at h ⊢
    cases hy : decide (l = y) with
    | true =>
      simp [hy]
    | false =>
      simp [hy] at h
      exact ih h

/-- (1) Labels only grow within a session. -/
theorem labels_only_grow (acc news : List Label) (l : Label)
    (h : mem l acc = true) : mem l (accumulateLabels acc news) = true := by
  induction news generalizing acc with
  | nil =>
    simpa [accumulateLabels] using h
  | cons n ns ih =>
    unfold accumulateLabels
    cases hmem : mem n acc with
    | true =>
      simp [hmem]
      exact ih acc h
    | false =>
      simp [hmem]
      exact ih (acc ++ [n]) (mem_append_right l n acc h)

/-- First-party ClawQL family (`source:clawql` or `source:clawql-*`). -/
def isClawqlFirstParty (lbl : Label) : Bool :=
  decide (lbl = "source:clawql") || lbl.startsWith "source:clawql-"

/--
  Executable `mayFlow` for a single destination (empty allow-list config).

  Rules (fail closed, match TS `mayFlow` with `emptyIfcFlowConfig` + one dest):
  1. Empty `fromUnion` always flows.
  2. Public destination always accepts.
  3. Else every label in `fromUnion` must be `public`, equal the destination,
     or (when dest is first-party ClawQL) another first-party family label.
-/
def mayFlow (fromUnion : List Label) (dest : Label) : Bool :=
  match fromUnion with
  | [] => true
  | _ :: _ =>
    if decide (dest = PUBLIC) then true
    else
      let destFamily := isClawqlFirstParty dest
      fromUnion.all (fun lbl =>
        decide (lbl = PUBLIC) || decide (lbl = dest) ||
          (destFamily && isClawqlFirstParty lbl))

/-- Write allowed iff combined session labels may flow to destination. -/
def writeAllowed (fromUnion : List Label) (dest : Label) : Bool :=
  mayFlow fromUnion dest

/-- (2) Write allowed only when mayFlow holds (definitional). -/
theorem write_allowed_iff_may_flow (fromUnion : List Label) (dest : Label) :
    writeAllowed fromUnion dest = mayFlow fromUnion dest := rfl

/-- A non-family label never flows into a family destination (empty config). -/
theorem non_family_blocked_into_family
    (lbl dest : Label)
    (hFrom : isClawqlFirstParty lbl = false)
    (hDest : isClawqlFirstParty dest = true)
    (hNotPublic : decide (lbl = PUBLIC) = false)
    (hNotEq : decide (lbl = dest) = false) :
    mayFlow [lbl] dest = false := by
  simp [mayFlow, hDest, hFrom, hNotPublic, hNotEq, Bool.and_false]

-- mayFlow monotonicity under from-set growth is property-tested in
-- packages/clawql-api/src/ifc/label-growth.property.test.ts (P11) against
-- this model's TS oracle (`leanOracleMayFlow`).

/--
  Explicit allow-list at a destination (mirrors TS `allowedSourcesByDest`).

  Allow-list only — no first-party family rule. The TS differential
  (`leanOracleMayFlowAllow`) keeps a map entry for `dest` so production
  takes the same branch; empty-config / family flows use `mayFlow` instead.
-/
def labelAllowed (lbl : Label) (allowed : List Label) : Bool :=
  decide (lbl = PUBLIC) || mem lbl allowed

/-- Recursive `List.all` so multi-label growth is an induction. -/
def allAllowed (fromUnion : List Label) (allowed : List Label) : Bool :=
  match fromUnion with
  | [] => true
  | lbl :: rest => labelAllowed lbl allowed && allAllowed rest allowed

def mayFlowAllow (fromUnion : List Label) (dest : Label) (allowed : List Label) : Bool :=
  match fromUnion with
  | [] => true
  | _ :: _ =>
    if decide (dest = PUBLIC) then true
    else if mem "*" allowed then true
    else allAllowed fromUnion allowed

/-- Allow-list membership is preserved under list append (growth). -/
theorem mem_allow_grow (lbl : Label) (A extra : List Label)
    (h : mem lbl A = true) : mem lbl (A ++ extra) = true := by
  induction extra generalizing A with
  | nil =>
    simpa using h
  | cons e es ih =>
    have hAe : mem lbl (A ++ [e]) = true := mem_append_right lbl e A h
    simpa [List.append_assoc] using ih (A ++ [e]) hAe

theorem labelAllowed_grow (lbl : Label) (A extra : List Label)
    (h : labelAllowed lbl A = true) :
    labelAllowed lbl (A ++ extra) = true := by
  simp [labelAllowed] at h ⊢
  cases hPub : decide (lbl = PUBLIC) with
  | true =>
    simp [hPub]
  | false =>
    simp [hPub] at h ⊢
    exact mem_allow_grow lbl A extra h

theorem allAllowed_grow (fromUnion : List Label) (A extra : List Label)
    (h : allAllowed fromUnion A = true) :
    allAllowed fromUnion (A ++ extra) = true := by
  induction fromUnion with
  | nil =>
    simp [allAllowed]
  | cons lbl rest ih =>
    cases hLbl : labelAllowed lbl A with
    | false =>
      simp [allAllowed, hLbl] at h
    | true =>
      cases hRest : allAllowed rest A with
      | false =>
        simp [allAllowed, hLbl, hRest] at h
      | true =>
        have hLbl' : labelAllowed lbl (A ++ extra) = true :=
          labelAllowed_grow lbl A extra (by simp [hLbl])
        have hRest' : allAllowed rest (A ++ extra) = true :=
          ih (by simp [hRest])
        simp [allAllowed, hLbl', hRest']

/--
  Allow-list growth is monotone for any from-set:
  `A ⊆ A′` (as `A ++ extra`) never turns an allowed flow into a blocked one.
-/
theorem allowlist_grow_monotone
    (fromUnion : List Label) (dest : Label) (A extra : List Label)
    (h : mayFlowAllow fromUnion dest A = true) :
    mayFlowAllow fromUnion dest (A ++ extra) = true := by
  match fromUnion with
  | [] =>
    simp [mayFlowAllow]
  | f :: fs =>
    simp [mayFlowAllow] at h ⊢
    cases hPub : decide (dest = PUBLIC) with
    | true =>
      simp [hPub]
    | false =>
      simp [hPub] at h ⊢
      cases hStar : mem "*" A with
      | true =>
        have : mem "*" (A ++ extra) = true := mem_allow_grow "*" A extra hStar
        simp [this]
      | false =>
        simp [hStar] at h ⊢
        exact allAllowed_grow (f :: fs) A extra h

theorem allowlist_singleton_grow
    (lbl dest : Label) (A extra : List Label)
    (hNotPub : decide (dest = PUBLIC) = false)
    (hNotStar : mem "*" A = false)
    (h : mayFlowAllow [lbl] dest A = true) :
    mayFlowAllow [lbl] dest (A ++ extra) = true :=
  allowlist_grow_monotone [lbl] dest A extra h

theorem fixture_allow_grow :
    mayFlowAllow ["source:github"] "source:slack" ["source:github"] = true ∧
      mayFlowAllow ["source:github"] "source:slack"
        (["source:github"] ++ ["source:jira"]) = true := by
  native_decide

/-- Fixture lemmas used by the TS differential suite (same inputs). -/
theorem fixture_empty_flows : mayFlow [] "source:slack" = true := rfl

theorem fixture_public_dest : mayFlow ["source:github"] PUBLIC = true := by
  native_decide

theorem fixture_same_source : mayFlow ["source:github"] "source:github" = true := by
  native_decide

theorem fixture_cross_source_blocked : mayFlow ["source:github"] "source:slack" = false := by
  native_decide

theorem fixture_public_label_ok : mayFlow [PUBLIC] "source:slack" = true := by
  native_decide

theorem fixture_family_into_memory :
    mayFlow ["source:clawql-skills"] "source:clawql-memory" = true := by
  native_decide

theorem fixture_third_party_into_memory_blocked :
    mayFlow ["source:github"] "source:clawql-memory" = false := by
  native_decide

end ClawQL.InformationFlow
