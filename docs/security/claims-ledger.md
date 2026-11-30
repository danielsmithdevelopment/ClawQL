# ClawQL security claims ledger

Nov 29, 2026 · @Daniel

Every public security claim about ClawQL should point to evidence someone else can rerun. This ledger lists each claim with its evidence and limits. Anything not listed here shouldn't be claimed.

## How to read it

A claim's status is the strongest kind of evidence behind it. Lower levels never stand in for higher ones.

| Status | Means | Example evidence |
| --- | --- | --- |
| **Tested on the wire** | A CI job drives the running server, process or cluster, and checks both the refusal and that the forbidden effect didn't happen. A fault proof shows the check goes red when the guard is removed. | D1, D2, D5, D6 rows |
| **Tested in-process** | A unit or process-level test calls the gate directly. It proves the gate works, but not that every path calls it. | `regulated-refusals.e2e.test.ts` |
| **Modeled** | A TLA+ spec proves the property for the design, and a weak config produces a counterexample. It proves nothing about the code unless the spec's README maps each guard to a source line. | `ApprovalChannel`, `X402Settlement` |
| **Render-checked** | `helm template` refuses the unsafe values. It proves nothing about what runs. | `test-helm-regulated-templates.sh` |
| **Documented only** | Written down with no automated check. Don't make this kind of claim publicly. | — |

Evidence must be something someone else can rerun from the repo: a workflow, a script, a spec and its config. A run ID helps, but it doesn't replace the check itself. "Reviewed by an AI model" counts as review, not evidence.

## The ledger

Of the claims made today, 14 have wire-level or modeled evidence. Four have no evidence yet: no telemetry, hardware-verified execution, credentials never shown to the agent, and taint labeling. One more, agents can't rewrite the rules, is only partly checked. Three of those five are the README's own headline wording. Sources are `README.md`, the `apps/www` pages (security, governance, government, enterprise, data handling) and `docs/security/secure-defaults.md`, all as of `main` at 2979586d. The next section maps each row ID to the repo files it comes from.

| # | Claim | Where it's made | Status | Evidence | Limits to state |
| --- | --- | --- | --- | --- | --- |
| C1 | Hash-chained WORM audit on every action; tamper-evident | README, governance page | Tested on the wire | D1 row 12 (`/chain/verify`); Bun and Node CBOR golden vectors in CI (Q1); two-process append test (Q2, U1); repair marker accepts only assessed indices below the dialect cutoff (R1, T1) | Tamper-*evident*, not tamper-proof: the local SQLite trail can be deleted whole by a host admin. "Every action" means every action through the gateway. Chains sealed by the Bun image before the fix aren't verifiable for content (see the advisory). |
| C2 | Write-once audit where remote Object Lock is configured | Data-handling page | Tested on the wire (boot check) | D1 row 2 and D2: boot refuses a bucket without Object Lock | LocalStack proves the configuration check, not that a real S3 enforces retention. |
| C3 | A person confirms before high-risk writes; agents can't approve | README rule 1, governance page | Tested on the wire and modeled | D1 rows 7, 7b, 7c, 8; D6a G5; DB1–DB10 with fault proofs; `ApprovalChannel` (`NoAgentApproval`, `RegulatedConsoleOnly`, the weak agent-credential config, `Quorum = 2`) | Applies to operations classified HIGH risk. It's only as good as the risk classification of each operation. |
| C4 | Agents can't forge approvals in the audit record | Implied by C1 and C3 | Tested on the wire | D1 row 7c: posting `HUMAN_APPROVAL` gets 400. HTTP append allows external-harness types only and stamps `appendedVia: "http"` (R2, S2) | The audit-key holder can still post external-harness events. |
| C5 | Regulated tier fails closed on unsafe configuration | `secure-defaults.md`, enterprise page | Tested on the wire and render-checked | D1 rows 1, 1b, 3, 4; K1; D6a G0; Helm H3 (12 flags) and R3/S3 (CIDRs) | Rendering can't see values supplied through `envFromSecret`. Runtime refusals are the backstop. |
| C6 | Tokens are verified, and scopes enforced per tool | Governance page | Tested on the wire | D1 rows 5 and 6; D6a G1–G4 with fault proofs (ALS rebinding per Session message) | Covers OIDC. Virtual keys aren't in the wire suites. |
| C7 | Default-deny egress | Governance page (marked "Partial") | Tested on the wire (regulated chart) | K4: `1.1.1.1:443`, `169.254.169.254` and cross-namespace probes are blocked from the MCP pod's network namespace, with positive controls (P1, D5) | Only for the Helm chart on a CNI that enforces NetworkPolicy. A process run outside it has no network enforcement. Endpoints known only by hostname need an FQDN-aware policy, which doesn't exist yet. Keep "Partial". |
| C8 | SSRF protection on fetches | `secure-defaults.md` | Tested on the wire | D1 row 11 (`https://` IP literals); `CLAWQL_SOURCES_ALLOW_HTTP` refused under regulated (I1) | A hostname that resolves to loopback isn't tested (F4). |
| C9 | Local-only inference under regulated | Enterprise page | Tested on the wire (process) | D1 row 10 with a live refusal from the inference server | Not tested in-cluster: regulated values leave inference off. |
| C10 | Payments settle before access is allowed; each proof is allowed at most once | `outbound-payment-approve.md` | Modeled and tested in-process | `X402Settlement` (`AllowImpliesSettled`, `AllowAtMostOnce`, same-replica race); D1 row 13; `settle: false` refused under regulated | At most once relies on the facilitator refusing a second settle. The replay cache is per process. Never say "exactly once". |
| C11 | Only signed ClawQL images run, enforced at admission | Security page, `image-signature-enforcement.md` | Tested on the wire (nightly) | D3 N1–N4 with fault proofs (run 46099783858), plus the stale-image gate | ClawQL images only; third-party images are digest-pinned, not signature-checked. D3 still needs three green nights in a row. |
| C12 | Hardened pods: non-root, read-only root filesystem, all capabilities dropped | Security page | Tested on the wire | K6 hard-fails on the live pod specs | Kata isolation isn't tested, because kind can't run it. |
| C13 | Managed approvals need the Approver role, a matching org and a real passkey | Governance page | Tested on the wire | DB1–DB10 (software ES256 authenticator, bad-signature refusal); DB9: harness flags refused in production (V1) | Dashboard route handlers only. The Supabase project's own settings are out of scope. |
| C14 | Desktop API: per-launch token and Host allowlist | Desktop docs | Tested on the wire | DT1–DT6 through the middleware and the `api/local/providers` handler, with fault proofs | The Electron main process isn't driven. |
| C15 | Self-hosting sends no product telemetry | README line 5 | **Tested on the wire** | `no-telemetry-wire.e2e.test.ts` (default profile, `unshare --net` + recording sink + outbound recorder); fault proof via `CLAWQL_C15_INJECT_OUTBOUND` | Public wording may stay "designed to" until operators are comfortable; the wire suite covers the default profile, not every optional exporter an operator might enable. |
| C16 | Hardware-verified trusted execution | README line 5, security page | **Documented only** | None in this pass. The TEE signer in CI is the in-process ECDSA signer, and Kata isn't tested | Make it say "optional" wherever it appears, and link the attestation docs, until there's a test with real attestation. |
| C17 | Credentials are encrypted in the vault, injected at the gateway and never shown to the agent | Data-handling page | **Not yet assessed** | The static audit fixed the desktop vault serving plaintext (8.02). No wire test | See open gaps. |
| C18 | Untrusted content stays labeled (taint) and can't silently become policy | README rule 3 | **Not yet assessed** | Not covered by either pass | See open gaps. |
| C19 | Agents can't rewrite the rules | README rule 4 | **Partly assessed** | Decline-only MCP resume (C3) and the append allowlist (C4) | Nothing tests whether policy files, Panguard rules or mandates can be written through tools. |
| C20 | Merkle-chained WORM and Arweave anchoring | Government page | **Wording corrected** | WORM seals a Merkle root every 100 appends (`MerkleBatchLayer`). Arweave in `clawql-release` anchors **release artifacts** (manifests/bundles), not the gateway WORM trail | Government copy now separates Core Merkle WORM from clawql-release Arweave permanence; program-outcome root anchoring called out as planned. |
| C21 | No FedRAMP authorization and no SOC 2 Type II report today | Enterprise, data-handling and governance pages | Accurate | — | Keep these. |

## Where the evidence lives

Every evidence ID in the ledger maps to files on `main`. Paths are relative to the repo root.

| IDs | What they are | Files |
| --- | --- | --- |
| Process-level checks | Gate functions called directly | `scripts/security/regulated-refusals.e2e.test.ts` |
| C15 | Default-profile no product telemetry (netns + sink) | `scripts/security/no-telemetry-wire.e2e.test.ts`, `scripts/security/c15-no-telemetry-session.mjs`, `scripts/security/c15-outbound-recorder.mjs`, `.github/workflows/no-telemetry-wire.yml` |
| D1 rows 1–13 (including 1b, 7b, 7c) | Real `dist/server-http.js` under the regulated profile | `scripts/security/regulated-wire.e2e.test.ts`, `.github/workflows/regulated-refusals.yml` |
| K1–K7, the in-cluster wire Job | The regulated Helm chart on kind with Calico | `scripts/kubernetes/test-regulated-kind.sh`, `scripts/kubernetes/regulated-kind-d5.sh`, `.github/workflows/regulated-kind.yml` |
| N1–N5 (D3) | The signed `:nightly` image with Kyverno enforcing | `test-regulated-kind.sh` with `MODE=signed`, `.github/workflows/regulated-kind-signed.yml` |
| H3, H5, R3/S3 | Helm render refusals | `scripts/kubernetes/test-helm-regulated-templates.sh` |
| G0–G5 (D6a) | gRPC over TLS against the real host | `scripts/security/regulated-grpc-wire.e2e.test.ts`, `scripts/security/d6a-fault-proofs.mjs` |
| DB1–DB10, DT1–DT6 (D6b) | Dashboard route handlers and desktop middleware | `apps/dashboard/src/app/api/managed/review/review.wire.test.ts`, `apps/dashboard/src/app/api/managed/security-keys/security-keys.wire.test.ts`, `apps/dashboard/src/lib/desktop-api-auth.wire.test.ts`; spec in `docs/security/dynamic-pass-d6-wire-surfaces.md` |
| `ApprovalChannel`, `X402Settlement` | TLA+ specs, each with weak configs that must produce a counterexample | `formal/tla/mandate/`, `formal/tla/payments/`, `.github/workflows/formal-mandate-tlc.yml` |
| Q1, R1, S1, T1, U1 | WORM encoder golden vectors, the repair marker and the dialect cutoff | `packages/clawql-audit/src/serialization.test.ts`, `chain-verify.ts`, `repair-dialect.ts`; advisory in `docs/security/advisories/2026-11-28-bun-cbor-worm-hash-collapse.md` |
| R2, S2 | HTTP append allowlist | `packages/clawql-audit/src/http/append-type-allowlist.ts` |

Fault proofs and run IDs are recorded in the PR bodies: #1584 (D6a), #1585 and #1586 (D6b), and #1565/#1566 (D3).

## Wording rules

Use the weaker word unless the ledger shows the evidence for the stronger one.

| Say | Don't say | Why |
| --- | --- | --- |
| tamper-evident | tamper-proof, immutable (for the local trail) | Verification detects changes. Only remote Object Lock prevents them. |
| at most once | exactly once | C10 depends on the facilitator refusing a second settle. |
| write-once where Object Lock is configured | write-once, unconditionally | C2 holds only with remote Object Lock. |
| default-deny egress on the regulated Helm chart (partial) | zero egress, air-gapped | C7 needs a CNI that enforces NetworkPolicy, and it has no hostname rules. |
| signed ClawQL images, verified at admission | all images signed | Third-party images are digest-pinned only (C11). |
| optional hardware attestation | hardware-verified (unqualified) | C16 has no test yet. |
| tested in CI against the regulated profile | certified, compliant, FedRAMP-ready, HIPAA-certified | Tests are evidence, not certification. No certification is held (C21). |
| refuses at boot | can't be misconfigured | Rendering can't see secret-supplied values (C5). |
| reviewed (by people or AI models) | audited and verified | No independent human security review has happened yet. |

Two standing rules also apply: don't name unannounced projects or partners, and make no claims about competitors.

## Threat model

The gateway is the trust boundary. Agents and the content they read are untrusted. Only people approve high-risk writes, and every crossing is recorded in the WORM trail.

[embedded content: trust boundary · the gateway and its four crossings]

**Assets to protect**

| Asset | Why it matters | Ledger rows |
| --- | --- | --- |
| Upstream credentials | Agents must never hold them; the gateway injects them at call time. | C17 |
| Approval authority | It's what turns an agent's request into a real high-risk write. | C3, C4, C13 |
| The audit record | It's the evidence for everything else. | C1, C2 |
| Regulated data | It must not leave allowed destinations, including model endpoints and community nodes. | C7, C9 |
| Payment authority | A spend should happen at most once per proof. | C10 |

**Attackers considered**

| Attacker | Can do | Main defenses |
| --- | --- | --- |
| A misbehaving or injected agent | Call any tool it's allowed to, with any arguments, and try to approve its own work | Scopes (C6), decline-only MCP (C3), mandates, egress guard (C7, C8) |
| Hostile content | Plant instructions in documents or tool outputs the agent reads | Taint labeling (C18, not yet assessed), plus the same defenses as above |
| A network caller without a token | Reach any exposed port | OIDC on every surface (C6), regulated refusals (C5), TLS for gRPC |
| The audit-key holder | Post entries through `POST /entries` | Type allowlist and `appendedVia` (C4) |
| A host administrator | Delete or edit local files | Only remote Object Lock (C2) helps. A host admin is out of scope for the local trail. |
| A compromised image or dependency | Run code inside the gateway | Signed images at admission (C11); digest pins for third-party images; pinned CI tools |

**Out of scope:** a compromised Kubernetes control plane, a malicious IdP, and hardware attacks. Kata and TEE attestation are optional and untested (C12, C16).

## Open gaps

These five claims need evidence before they appear in public copy as they're worded now. Until then, weaken the wording as the last column says.

| Claim | What would close it | Wording until then |
| --- | --- | --- |
| C15: no telemetry when self-hosted | **Closed (wire):** `npm run test:no-telemetry-wire` — default profile under `unshare --net`, recording sink + outbound recorder, fault proof with `CLAWQL_C15_INJECT_OUTBOUND`. | "Self-hosted ClawQL is designed to send no product telemetry" with a link to the privacy policy (kept until operators prefer the stronger claim). |
| C16: hardware-verified trusted execution | A test that checks a real attestation report (the clawql-tee path) and refuses on a bad measurement. Until then, it stays an optional, untested feature. | "Optional hardware attestation (clawql-tee)". Take "hardware-verified" out of the README's opening line. |
| C17: credentials never shown to the agent | A wire test that stores a credential in the vault and runs every tool that can echo input or output (`execute`, `search`, `read_around`, error paths, WORM entries). It asserts the secret's bytes never appear in any tool result, log line or audit entry. | "Credentials are injected at the gateway". Drop "never shown" until the test exists. |
| C18: taint labeling | A test where hostile content tries to change policy: it asks the agent to call a tool that widens scope, writes a mandate or edits Panguard rules. It asserts the label survives every hop, and that the change is refused or parked. | Keep the README rule, but don't repeat it in sales copy yet. |
| C19: agents can't rewrite the rules | The same red-team suite as C18, aimed at policy files, mandates and Panguard rules, through every tool that can write. | As for C18. |

Two more items aren't claims but should be on record:

- **C20 wording:** checked — `clawql-release` Arweave anchors release artifacts only; government copy updated accordingly.
- **No independent review:** every review so far has been an AI model checking another model's code. Before a regulated customer relies on C1–C14, get a penetration test and a cryptographic review of the WORM sealing from an independent human security firm.

**Keeping this current:** update the ledger in the same PR that changes a claim's evidence. A copy change that strengthens a claim needs a ledger row first.
