# D6: wire-level checks beyond HTTP MCP

Nov 28, 2026 · dynamic pass follow-up

Claims-ledger evidence PRs (C15+ open gaps, including #1593/#1594/#1596) are
reviewed in [`claims-ledger-reviews.md`](./claims-ledger-reviews.md) — not in this
D6 surface matrix.

D1–D5 prove regulated refusals on Streamable HTTP and on kind. They leave three
surfaces that the static audit fixed but never drove over the wire:

| Surface                       | Audit IDs                          | Today                                                                                   |
| ----------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------- |
| MCP over **gRPC**             | **gRPC-S1**, **gRPC-T1** (Pass-2)  | Unit tests in `mcp-grpc-transport`; host wires auth in `src/http/mcp-http-server.ts`    |
| **Dashboard** managed approve | **AA1**, **AA2**, **BB1**, **CC2** | Unit tests in `apps/dashboard/src/lib/api-auth.test.ts` + session / WebAuthn modules    |
| **Desktop** dashboard         | **8.02**                           | Unit tests for Host allowlist + token shape; Electron cookie install untested over HTTP |

**ID namespace:**

- **gRPC-S1 / gRPC-T1** are Pass-2 transport findings (`2f9ebc40b`, `c7f033118`).
  They are **not** WORM **S1/T1** (`WORM_DIALECT_FIXED` / `repair-dialect`, #1578).
- Matrix rows use **G\*** (gRPC), **DB\*** (dashboard), **DT\*** (desktop) so they
  never collide with the D1–D6 PR series or the D2 review IDs (E1–E9).

**D6a** (Part A gRPC) and **D6b** (Parts B–C dashboard + desktop) are
implemented as Vitest wire suites. Do not weaken a gate to get green. There are
**no** separate `docs/**/D[1-5]*.md` files — D1–D5 live as suites under
`scripts/security/` and kind scripts; match the D1 table style in
`scripts/security/README.md`. D6b: `apps/dashboard` `*.wire.test.ts` +
`npm run test:d6b-wire --prefix apps/dashboard`.

## Status of the rest of the pass

**The dynamic pass is complete** (closed 2026-12-08): D1–D6 are on `main` and D3 has its three consecutive green scheduled nights.

| Item                                         | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1–D5, Q1/Q2, P1, R1–R5, S1–S3, T1, advisory | On `main`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| U1 (`WORM_DIALECT_FIXED` boot race)          | Merged (#1581). Low follow-up: expression index on entry `type` for the under-lock lookup.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **D3 close-out**                             | **Done.** Three consecutive green scheduled nights of `regulated-kind-signed.yml` after the openssl/age reset: `47543743703`, `47674885480`, `47920943628` (Dec 7 schedule, delivered late; full `SIGNED OK`, image age 2h). Earlier attempts: night 1 `46165711946` (2026-11-28) green, then `46285321847` (2026-11-29) failed on a stale `:nightly` and reset the streak; the stale-image gate and K2 log capture were hardened before counting again. Manual `workflow_dispatch` and fault-oracle runs were not counted. |
| **D6**                                       | **Done.** **D6a** + **D6b** (#1585) + **Y1/Y2** (#1586) on `main`; D3 closed above.                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Rules (same as D1–D5)

- No real credentials. Mint keys, JWTs, WebAuthn fixtures, and desktop tokens per run.
- Assert the **effect**, not just the error status.
- A red row is a finding — file it; do not loosen the expectation.
- Careful wording: test evidence for these surfaces, not certification.
- Prefer **at most once**; never “exactly once”.

---

## Part A — gRPC (gRPC-S1 / gRPC-T1)

### What the audit fixed

- **gRPC-S1** (`packages/mcp-grpc-transport`): every protobuf MCP handler and the
  `Session` bidi stream go through `authorizeMetadata`. `CallTool` is
  server-streaming — the wrapper must detect that and emit
  `UNAUTHENTICATED` **without** invoking a missing unary callback (that path
  used to crash the Node process).
- **gRPC-T1**: after a successful authorize on `Session`, claims are rebound via
  `runWithAuthContext` around **every** inbound message — not only at connect —
  so ATR / tenant ALS stay correct for tool calls mid-stream.
- Related Pass-2 siblings (fold into the suite when cheap): **T2** empty/missing
  scope → deny (`[]`); regulated **TLS required** when `CLAWQL_TIER=regulated`
  (no plaintext listen).

Host wiring (`src/http/mcp-http-server.ts`): `authorizeMetadata` maps gRPC
metadata → headers → `resolveAtrClaimsFromHeadersEffect` with the same gateway
auth config as HTTP; `runWithAuthContext` is `runWithMcpRequestContext`.

### Harness

1. Build once so `dist/server-http.js` exists (reuse D1).
2. Spawn under regulated with `ENABLE_GRPC=1` and **self-signed TLS** (same
   pattern as kind’s D2b gRPC secret). Do not use `GRPC_ALLOW_INSECURE` under
   regulated for the happy path.
3. Reuse D1’s OIDC PEM mint; put the bearer in gRPC metadata as `authorization`.
4. Client helpers: `packages/mcp-grpc-transport/src/grpc-call-tool-client.ts`
   (`callToolServerStreamingGrpc`), Session JSON-RPC helpers in package tests /
   `src/test-utils/grpc-mcp-parity.ts`.

### Refusal matrix

| #                | Trigger                                                                                                                                | Expected refusal                                                                            | Must not happen                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| G0               | `CLAWQL_TIER=regulated` + `ENABLE_GRPC=1` with **no** `GRPC_TLS_*` certs                                                               | Boot refuse (non-zero / never listen on gRPC)                                               | Plaintext gRPC accept connections                                                                                  |
| G1 (**gRPC-S1**) | `CallTool` (server-streaming) with **no** auth metadata                                                                                | `UNAUTHENTICATED`                                                                           | Process stays up (`unhandledRejection` count unchanged); no tool side effect; sink not hit                         |
| G2               | Valid metadata with **wrong** `aud` / expired / bad signature                                                                          | `UNAUTHENTICATED`                                                                           | Same as G1                                                                                                         |
| G3 (**T2**)      | Valid agent token **without** `execute` scope (or empty scope), CallTool for an execute-family tool                                    | Out-of-scope / empty-scope refuse                                                           | Sink not hit; no pending mandate                                                                                   |
| G4 (**gRPC-T1**) | Open `Session` with a valid token that carries tenant T and subject S; after `initialize`, on message **N>1** park a HIGH-risk execute | Pending mandate row exists and carries **tenant T** and **subject S** from the token claims | Row missing, unscoped, or belonging to another tenant/subject when ALS was cleared between messages (fault oracle) |
| G5               | Same as HTTP D1 row 7 over gRPC Session: park HIGH-risk execute, then `resume` with `decision: approve` on MCP                         | Decline-only / cannot self-approve                                                          | Still `pending`; no `HUMAN_APPROVAL`                                                                               |

**Done when:** G0–G5 pass against the real host binary; deleting
`authorizeMetadata` or `runWithAuthContext` in `mcp-http-server.ts`, or the
streaming branch in `wrapServiceWithAuth`, turns at least one row red. Record
which rows in the implementation PR. Extend `regulated-refusals.yml` (or a
sibling workflow) path-filtered on `packages/mcp-grpc-transport/**` and
`src/http/mcp-http-server.ts`.

**Existing unit coverage (keep):**
`grpc-auth-streaming.test.ts` (**gRPC-S1** process-stay-up).
`grpc-auth-scope.test.ts` covers T2 mapping helpers — **not** a Session
message-N>1 ALS wire proof; G4 closes that gap.

---

## Part B — Dashboard approve route (AA1 / AA2 / BB1 / CC2)

### What the audit fixed

| ID      | Rule                                                                                                                                                              | Code                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **AA1** | Role and org come only from Supabase **`app_metadata`**, never `user_metadata` (users can forge via `updateUser`)                                                 | `apps/dashboard/src/lib/managed/session.ts`               |
| **AA1** | When the company has an org record, its member row decides the role; the `app_metadata` role is only a copy. Hosted mode never grants admin without an org record | `apps/dashboard/src/lib/managed/org-role.ts`              |
| **AA2** | Approve requires a **structured** WebAuthn proof (`method: "webauthn"` + `response`); raw attestation/signature strings are rejected                              | `isWebAuthnApprovalProof` + `POST /api/managed/review`    |
| **BB1** | No invented org: missing `app_metadata.org_id` → 403; privileged routes need membership (admin for keys/billing)                                                  | `requireManagedOrgSession` / `requireManagedAdminSession` |
| **CC2** | Recent interactive sign-in for first passkey enrollment uses **`auth_time`** (or `amr[].timestamp`), **never `iat`**                                              | `accessTokenAuthTimeSec` in `approve-webauthn.ts`         |

Route under test: `apps/dashboard/src/app/api/managed/review/route.ts`
(`CLAWQL_CONSOLE_SURFACE=managed`). Challenge issue: `action: "approve_challenge"`.
Decide: `decision: "approve"` with `approvalProof`.

### Harness

1. Run the dashboard (Next) with managed console on, **without**
   `CLAWQL_E2E_HARNESS=1` for negative AA2 / DB9 rows (harness accepts
   `e2e-passkey` today — that is **V1** and must be fixed before D6b).
2. Stub Supabase `/auth/v1/user` (loopback) so the harness can mint access tokens
   and control `app_metadata` vs `user_metadata` independently.
3. For AA2 positive control, either:
   - register a Soft WebAuthn credential in the test process and complete
     `approve_challenge` → assertion, or
   - keep crypto verify in a focused integration test and keep the wire suite on
     shape + route gating (document which).
4. Seed one review item the org can approve (reuse managed live review fixtures /
   mock store used by dashboard e2e).

### Refusal matrix

| #             | Trigger                                                                                                                                                             | Expected                                                                                                     | Must not happen                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| DB1           | Bearer whose **only** elevated role/org is in `user_metadata` (empty `app_metadata`)                                                                                | Session is Member / no org; approve → **403** (AA1 + BB1)                                                    | Approve succeeds; no mandate / no `HUMAN_APPROVAL`-class side effect |
| DB2           | Valid org Member (not Approver/Admin) posts `decision: approve`                                                                                                     | **403** Approver role required                                                                               | Review item leaves `pending`                                         |
| DB3           | Approver posts approve **without** `approvalProof`                                                                                                                  | **403** Passkey required                                                                                     | Item still pending                                                   |
| DB4 (**AA2**) | Approver posts approve with `{ method: "nfc_security_key", attestation: "…" }` or a bare string / signature-only object                                             | **403**; proof rejected as non-WebAuthn                                                                      | Item still pending                                                   |
| DB5           | Approver with org A, review belongs to org B (or deploy `CLAWQL_MANAGED_ORG_ID` mismatch)                                                                           | **403** org membership / mismatch (BB1 / CC1)                                                                | Cross-org approve                                                    |
| DB6 (**CC2**) | First-passkey enroll with JWT that has only fresh **`iat`**, no `auth_time` / `amr`                                                                                 | **403** `recent_sign_in_required`                                                                            | Enrollment options issued                                            |
| DB7           | First-passkey enroll with fresh **`auth_time`**                                                                                                                     | Challenge options issued                                                                                     | —                                                                    |
| DB8           | Positive: Approver + valid WebAuthn assertion from an in-process software authenticator                                                                             | Approve succeeds                                                                                             | —                                                                    |
| DB10 (**Y2**) | Well-formed WebAuthn assertion with a bad signature (or wrong challenge)                                                                                            | **403** Passkey assertion failed; item still pending                                                         | Approve succeeds                                                     |
| DB9 (**V1**)  | Production build (`NODE_ENV=production`) with managed console and `CLAWQL_E2E_HARNESS=1` (also cover `CLAWQL_MANAGED_AUTH_MOCK` / `CLAWQL_DESKTOP_MANAGED_FIXTURE`) | Process **refuses to boot**, or the flag is ignored so mock auth stays off; `e2e-passkey` stays **rejected** | Mock session / `e2e-passkey` approve succeeds in production          |

**Done when:** every negative row is reachable over HTTP against the real route
handlers; flipping session.ts to read role from `user_metadata` turns DB1 red;
accepting string proofs turns DB4 red; using `iat` in `accessTokenAuthTimeSec`
turns DB6 red; allowing `CLAWQL_E2E_HARNESS=1` in production turns DB9 red.

Put the suite under `apps/dashboard` (Vitest against `Next` request handlers or
a small `node` harness that imports the route modules). Path-filter
`apps/dashboard/src/app/api/managed/review/**`, `lib/api-auth.ts`,
`lib/managed/session.ts`, `lib/managed/approve-webauthn.ts`.

**Out of scope here:** mobile PhoneApprove NFC (separate surface; AA2 already
rejects NFC-shaped proofs on the web route). Dashboard `/api/e2e/*` fixtures
exercise approve UX under `CLAWQL_E2E_HARNESS=1` — they are **not** production
auth-gate evidence and must not substitute for DB1–DB9. **V1 must ship before
D6b** so DB9 is a real gate, not a documented hole.

Cross-link: HTTP D1 rows 7/8 and TLA `ApprovalChannel` already cover regulated
MCP / operator decline-only and console-only approve; G5 repeats the MCP half
on gRPC.

Fix commits (dashboard series): `d8bbde57a` (AA1/AA2), `bf07f5784` (BB1–BB3),
`bf91cf9bf` (CC1–CC3).

---

## Part C — Desktop per-launch cookie + Host allowlist (8.02)

### What the audit fixed

- Desktop mode (`CLAWQL_DESKTOP_MODE=1`) requires a **per-launch**
  `CLAWQL_DESKTOP_API_TOKEN` (cookie `clawql-desktop-api-token` or header
  `x-clawql-desktop-token`).
- `/api/**` middleware + `assertApiHostAllowed` refuse non-allowlisted `Host`
  (default `127.0.0.1,localhost`) — DNS-rebinding protection.
- Electron (`apps/desktop/src/paths.mjs` + `services.mjs`) mints the token when
  unset and installs the httpOnly cookie for the dashboard origin.

**Known residual (AA4 / Z4 class):** the token lives in process env; an agent
shell as the same OS user can read it. Spec must not claim otherwise. Structural
answer remains sandboxed agents or approve on another device.

### Harness

1. Start the dashboard the way desktop does: `CLAWQL_DESKTOP_MODE=1`, minted
   token, `CLAWQL_DASHBOARD_ALLOWED_HOSTS=127.0.0.1,localhost`, listen on
   `127.0.0.1:3040` (or free port).
2. Do **not** require a full Electron binary for the matrix — drive HTTP like
   the cookie jar Electron would set. Optionally add one smoke that imports
   `mintDesktopApiToken` / `desktopServiceEnv` and asserts a new token each call
   when env is unset.
3. Hit a gated route such as `GET /api/local/providers` (desktop local API).

### Refusal matrix

| #   | Trigger                                                          | Expected                                                | Must not happen                    |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------- |
| DT1 | No cookie / header / bearer                                      | **401** Authentication required (middleware or handler) | Providers / vault JSON returned    |
| DT2 | Wrong token                                                      | **401**                                                 | Same                               |
| DT3 | Correct token, `Host: evil.example`                              | **403** Forbidden host                                  | Handler body                       |
| DT4 | Correct token, `Host: 127.0.0.1:<port>`                          | **200** (or masked providers list)                      | —                                  |
| DT5 | Two consecutive `desktopServiceEnv()` calls without preset token | Distinct `CLAWQL_DESKTOP_API_TOKEN` values (per-launch) | Stable cross-process default token |
| DT6 | Token from a **previous** launch (env rotated; old cookie sent)  | **401**                                                 | Stale cookie still accepted        |

**Done when:** DT1–DT6 pass; removing Host checks turns DT3 red; accepting any
bearer turns DT1/DT2 red. CI job path-filtered on `apps/desktop/**` and
`apps/dashboard/src/middleware.ts` + `lib/api-auth.ts`.

Fix commit batch: `03505b30b` (8.01–8.08). Note MCP `MCP_ALLOWED_HOSTS` is a
related idea on the gateway, not this desktop dashboard surface.

### Review leftovers (Y1 / Y2)

| #      | Severity | Finding                                                                                                              | Fix                                                                                                                                                                                        |
| ------ | -------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Y1** | Medium   | DT1–DT4 and DT6 called `requireDesktopApiAuth` directly, never through `middleware.ts` or an `/api/local/*` handler. | **Done:** rows run through middleware then `api/local/providers` GET. Fault: drop route `requireDesktopApiAuth` → **DT2** (and DT6) go red — middleware only checks credential _presence_. |
| **Y2** | Medium   | DB8 used non-prod `e2e-passkey`; no row exercised real assertion verify.                                             | **Done:** DB8 uses an in-process ES256 software authenticator; **DB10** submits a well-formed assertion with a corrupted signature → 403, still pending.                                   |

---

## V1 (product — fix before D6b)

**Finding:** `session.ts` enables mock auth when `CLAWQL_E2E_HARNESS=1` (or
desktop managed fixture) even under `NODE_ENV=production`, and `api-auth.ts`
then accepts the plain string `e2e-passkey` as an approval proof. That one env
var turns off both sign-in and the passkey requirement for managed approvals,
defeating 8.01’s “cloud production never allows mock”.

**Fix (own PR):**

- When `NODE_ENV=production` and the console surface is managed, **refuse to
  boot** if `CLAWQL_E2E_HARNESS`, `CLAWQL_MANAGED_AUTH_MOCK`, or
  `CLAWQL_DESKTOP_MANAGED_FIXTURE` is set.
- Keep the harness for non-production builds only.
- Helm chart and Pulumi deploy **fail** if any of those flags is set.
- DB9 in this spec is the wire oracle for that fix.

---

## Suggested packaging

| Piece                   | Location                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| gRPC wire suite (D6a)   | `scripts/security/regulated-grpc.e2e.test.ts` (+ harness next to D1)                     |
| Dashboard approve suite | `apps/dashboard/src/app/api/managed/review/review.wire.test.ts` (name TBD)               |
| Desktop 8.02 suite      | `apps/desktop/src/api-auth.wire.test.mjs` or dashboard middleware wire test              |
| CI                      | Extend `regulated-refusals.yml` **or** add `regulated-wire-surfaces.yml` with three jobs |
| Docs                    | This file + a short pointer in `scripts/security/README.md`                              |

Ship as **one PR** if the harness shares D1’s OIDC/MinIO setup for gRPC; otherwise
split **D6a (gRPC)** / **D6b (dashboard+desktop)** so review stays focused.
**V1 lands before D6b.**

## Fault-removal proofs (record once in the implementation PR)

1. Drop `authorizeMetadata` from the host gRPC start → G1/G2 admit.
2. Delete the streaming branch in `wrapServiceWithAuth` (treat CallTool as unary) → G1 crashes or mis-handles (must go red).
3. Clear `runWithAuthContext` → G4’s pending row lacks tenant/subject (or park fails unscoped).
4. Read role from `user_metadata` → DB1 admits approve.
5. Treat string `approvalProof` as valid → DB4 admits.
6. Use `iat` as auth time → DB6 enroll succeeds without `auth_time`.
7. Allow `CLAWQL_E2E_HARNESS=1` in production → DB9 fails (boot succeeds + `e2e-passkey` works).
8. Disable Host allowlist → DT3 returns 200.
9. Skip TLS requirement under regulated → G0 admits plaintext.

## Open questions (resolve in the implementation PR)

1. **WebAuthn in CI:** Soft authenticator vs shape-only negatives + one crypto
   integration job with `@simplewebauthn/server` fixtures.
2. **Electron:** whether DT5/DT6’s HTTP+env mint is enough or a headed smoke is
   required for `installDesktopApiTokenCookie`.
