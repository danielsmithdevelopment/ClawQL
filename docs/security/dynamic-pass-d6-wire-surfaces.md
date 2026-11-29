# D6: wire-level checks beyond HTTP MCP

Nov 28, 2026 · dynamic pass follow-up

D1–D5 prove regulated refusals on Streamable HTTP and on kind. They leave three
surfaces that the static audit fixed but never drove over the wire:

| Surface                       | Audit IDs                          | Today                                                                                   |
| ----------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------- |
| MCP over **gRPC**             | **S1**, **T1**                     | Unit tests in `mcp-grpc-transport`; host wires auth in `src/http/mcp-http-server.ts`    |
| **Dashboard** managed approve | **AA1**, **AA2**, **BB1**, **CC2** | Unit tests in `apps/dashboard/src/lib/api-auth.test.ts` + session / WebAuthn modules    |
| **Desktop** dashboard         | **8.02**                           | Unit tests for Host allowlist + token shape; Electron cookie install untested over HTTP |

This PR is the **spec only**. Implementation is a follow-up Cursor handoff (same
shape as D1: harness + matrix + CI job). Do not weaken a gate to get green.

## Status of the rest of the pass

| Item                                         | Status                                                                                                                                                                                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1–D5, Q1/Q2, P1, R1–R5, S1–S3, T1, advisory | On `main`                                                                                                                                                                                                                               |
| U1 (`WORM_DIALECT_FIXED` boot race)          | Follow-up PR after the advisory                                                                                                                                                                                                         |
| **D3 close-out**                             | Needs **three consecutive green scheduled** nights of `regulated-kind-signed.yml`. First scheduled green: run `46165711946` (2026-11-28). Manual `workflow_dispatch` greens and the fault-removal oracle do not count toward the three. |
| **D6**                                       | This document                                                                                                                                                                                                                           |

## Rules (same as D1–D5)

- No real credentials. Mint keys, JWTs, WebAuthn fixtures, and desktop tokens per run.
- Assert the **effect**, not just the error status.
- A red row is a finding — file it; do not loosen the expectation.
- Careful wording: test evidence for these surfaces, not certification.
- Prefer **at most once**; never “exactly once”.

---

## Part A — gRPC (S1 / T1)

### What the audit fixed

- **S1** (`packages/mcp-grpc-transport`): every protobuf MCP handler and the
  `Session` bidi stream go through `authorizeMetadata`. Streaming refusals must
  call `call.destroy` / end with `UNAUTHENTICATED` **without** invoking a missing
  unary callback (that path used to crash the process).
- **T1**: after a successful authorize on `Session`, claims are rebound via
  `runWithAuthContext` around **every** inbound message — not only at connect —
  so ATR / tenant ALS stay correct for tool calls mid-stream.

Host wiring (`src/http/mcp-http-server.ts`): `authorizeMetadata` maps gRPC
metadata → headers → `resolveAtrClaimsFromHeadersEffect` with the same gateway
auth config as HTTP; `runWithAuthContext` is `runWithMcpRequestContext`.

### Harness

1. Build once so `dist/server-http.js` exists (reuse D1).
2. Spawn under regulated with `ENABLE_GRPC=1`, self-signed TLS (or
   `GRPC_ALLOW_INSECURE=1` only if regulated still allows it — prefer TLS like
   kind’s D2b secret).
3. Reuse D1’s OIDC PEM mint; put the bearer in gRPC metadata as `authorization`.
4. Client helpers already exist: `callToolServerStreamingGrpc`, Session JSON-RPC
   helpers in `mcp-grpc-transport` tests / `src/test-utils/grpc-mcp-parity.ts`.

### Refusal matrix

| #           | Trigger                                                                                                                                                            | Expected refusal                                   | Must not happen                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| G1          | `CallTool` (unary or server-streaming) with **no** auth metadata                                                                                                   | `UNAUTHENTICATED`                                  | Process stays up (`unhandledRejection` count unchanged); no tool side effect; sink not hit            |
| G2          | Valid metadata with **wrong** `aud` / expired / bad signature                                                                                                      | `UNAUTHENTICATED`                                  | Same as G1                                                                                            |
| G3          | Valid agent token **without** `execute` scope, CallTool for an execute-family tool                                                                                 | Out-of-scope refusal (confirm status/code)         | Sink not hit; no pending mandate                                                                      |
| G4 (**T1**) | Open `Session` with a valid token; after `initialize`, send a tool call that requires ATR scope while proving ALS is bound (e.g. scoped tool or tenant-gated path) | Succeeds only with claims present for that message | A deliberate host stub that clears ALS between messages must turn this red once (fault-removal proof) |
| G5          | Same as D1 row 7 over gRPC Session: park HIGH-risk execute, then `resume` with `decision: approve` on MCP                                                          | Decline-only / cannot self-approve                 | Still `pending`; no `HUMAN_APPROVAL`                                                                  |

**Done when:** G1–G5 pass against the real host binary; deleting
`authorizeMetadata` or `runWithAuthContext` in `mcp-http-server.ts` turns at
least one row red. Record which rows in the implementation PR. Extend
`regulated-refusals.yml` (or a sibling workflow) path-filtered on
`packages/mcp-grpc-transport/**` and `src/http/mcp-http-server.ts`.

**Existing unit coverage (keep):**
`packages/mcp-grpc-transport/src/grpc-auth-streaming.test.ts` (S1 process-stay-up).

---

## Part B — Dashboard approve route (AA1 / AA2 / BB1 / CC2)

### What the audit fixed

| ID      | Rule                                                                                                                                 | Code                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| **AA1** | Role and org come only from Supabase **`app_metadata`**, never `user_metadata` (users can forge via `updateUser`)                    | `apps/dashboard/src/lib/managed/session.ts`               |
| **AA2** | Approve requires a **structured** WebAuthn proof (`method: "webauthn"` + `response`); raw attestation/signature strings are rejected | `isWebAuthnApprovalProof` + `POST /api/managed/review`    |
| **BB1** | No invented org: missing `app_metadata.org_id` → 403; privileged routes need membership (admin for keys/billing)                     | `requireManagedOrgSession` / `requireManagedAdminSession` |
| **CC2** | Recent interactive sign-in for first passkey enrollment uses **`auth_time`** (or `amr[].timestamp`), **never `iat`**                 | `accessTokenAuthTimeSec` in `approve-webauthn.ts`         |

Route under test: `apps/dashboard/src/app/api/managed/review/route.ts`
(`CLAWQL_CONSOLE_SURFACE=managed`). Challenge issue: `action: "approve_challenge"`.
Decide: `decision: "approve"` with `approvalProof`.

### Harness

1. Run the dashboard (Next) with managed console on, **without**
   `CLAWQL_E2E_HARNESS=1` for negative AA2 rows (harness accepts `e2e-passkey`).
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

| #            | Trigger                                                                                                                 | Expected                                                  | Must not happen                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------- |
| D1           | Bearer whose **only** elevated role/org is in `user_metadata` (empty `app_metadata`)                                    | Session is Member / no org; approve → **403** (AA1 + BB1) | Approve succeeds; no mandate / no `HUMAN_APPROVAL`-class side effect |
| D2           | Valid org Member (not Approver/Admin) posts `decision: approve`                                                         | **403** Approver role required                            | Review item leaves `pending`                                         |
| D3           | Approver posts approve **without** `approvalProof`                                                                      | **403** Passkey required                                  | Item still pending                                                   |
| D4 (**AA2**) | Approver posts approve with `{ method: "nfc_security_key", attestation: "…" }` or a bare string / signature-only object | **403**; proof rejected as non-WebAuthn                   | Item still pending                                                   |
| D5           | Approver with org A, review belongs to org B (or deploy `CLAWQL_MANAGED_ORG_ID` mismatch)                               | **403** org membership / mismatch (BB1 / CC1)             | Cross-org approve                                                    |
| D6 (**CC2**) | First-passkey enroll with JWT that has only fresh **`iat`**, no `auth_time` / `amr`                                     | **403** `recent_sign_in_required`                         | Enrollment options issued                                            |
| D7           | First-passkey enroll with fresh **`auth_time`**                                                                         | Challenge options issued                                  | —                                                                    |
| D8           | Positive: Approver + valid WebAuthn assertion (or documented soft fixture)                                              | Approve succeeds                                          | —                                                                    |

**Done when:** every negative row is reachable over HTTP against the real route
handlers; flipping session.ts to read role from `user_metadata` turns D1 red;
accepting string proofs turns D4 red; using `iat` in `accessTokenAuthTimeSec`
turns D6 red.

Put the suite under `apps/dashboard` (Vitest against `Next` request handlers or
a small `node` harness that imports the route modules). Path-filter
`apps/dashboard/src/app/api/managed/review/**`, `lib/api-auth.ts`,
`lib/managed/session.ts`, `lib/managed/approve-webauthn.ts`.

**Out of scope here:** mobile PhoneApprove NFC (separate surface; AA2 already
rejects NFC-shaped proofs on the web route).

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
| E1  | No cookie / header / bearer                                      | **401** Authentication required (middleware or handler) | Providers / vault JSON returned    |
| E2  | Wrong token                                                      | **401**                                                 | Same                               |
| E3  | Correct token, `Host: evil.example`                              | **403** Forbidden host                                  | Handler body                       |
| E4  | Correct token, `Host: 127.0.0.1:<port>`                          | **200** (or masked providers list)                      | —                                  |
| E5  | Two consecutive `desktopServiceEnv()` calls without preset token | Distinct `CLAWQL_DESKTOP_API_TOKEN` values (per-launch) | Stable cross-process default token |

**Done when:** E1–E5 pass; removing Host checks turns E3 red; accepting any
bearer turns E1/E2 red. CI job path-filtered on `apps/desktop/**` and
`apps/dashboard/src/middleware.ts` + `lib/api-auth.ts`.

---

## Suggested packaging

| Piece                   | Location                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| gRPC wire suite         | `scripts/security/regulated-grpc.e2e.test.ts` (+ harness next to D1)                     |
| Dashboard approve suite | `apps/dashboard/src/app/api/managed/review/review.wire.test.ts` (name TBD)               |
| Desktop 8.02 suite      | `apps/desktop/src/api-auth.wire.test.mjs` or dashboard middleware wire test              |
| CI                      | Extend `regulated-refusals.yml` **or** add `regulated-wire-surfaces.yml` with three jobs |
| Docs                    | This file + a short pointer in `scripts/security/README.md`                              |

Ship as **one PR** if the harness shares D1’s OIDC/MinIO setup for gRPC; otherwise
split **D6a (gRPC)** / **D6b (dashboard+desktop)** so review stays focused.

## Fault-removal proofs (record once in the implementation PR)

1. Drop `authorizeMetadata` from the host gRPC start → G1 or G2 goes green-false (admitted).
2. Clear `runWithAuthContext` → G4 fails the ALS assertion.
3. Read role from `user_metadata` → D1 admits approve.
4. Treat string `approvalProof` as valid → D4 admits.
5. Use `iat` as auth time → D6 enroll succeeds without `auth_time`.
6. Disable Host allowlist → E3 returns 200.

## Open questions (resolve in the implementation PR)

1. **Regulated + gRPC TLS:** kind already mounts a self-signed secret. Prefer the
   same for the process-level gRPC wire suite so `GRPC_ALLOW_INSECURE` is not a
   regulated bypass.
2. **WebAuthn in CI:** Soft authenticator vs shape-only negatives + one crypto
   integration job with `@simplewebauthn/server` fixtures.
3. **Electron:** whether E5’s env mint is enough or a headed smoke is required
   for the cookie install path (`installDesktopApiTokenCookie`).
