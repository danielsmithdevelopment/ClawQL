# T40 test plan run list

**This replaces the version merged in [#1976](https://github.com/danielsmithdevelopment/ClawQL/pull/1976). Do not use the counts in that version. They were unreliable.** In 218 of its 241 Partial rows, "Missing" only repeated the expected result. 296 rows shared a general note about their section instead of naming a test. Many rows named the Full behavioral matrix, which has failed every night since December 17.

Prepared December 27, 2026, against `main` at `30dac41fd`. It lists what tests already check in each row of [the test plan](cloud-behavioral-test-plan.md), and what T40 still has to run. **No row here is a T40 pass.** T40 is done only after three full runs on the last T38a candidate, apart from the rows only Daniel can do.

## Summary

| Result         | Launch | Later | Total |
| -------------- | ------ | ----- | ----- |
| Covered by T22 | 1      | 0     | 1     |
| Covered by CI  | 148    | 0     | 148   |
| Partial        | 267    | 4     | 271   |
| Manual         | 79     | 25    | 104   |
| Not checked    | 0      | 0     | 0     |
| Total          | 495    | 29    | 524   |

## How to read a row

- **Covered by T22:** a written step of the launch journey checks the whole expected result.
- **Covered by CI:** a test checks the whole expected result, and a job on `main` ran it.
- **Partial:** a test or journey step checks some of it. "Asserted" says what is checked. "Missing" says what is not.
- **Manual:** no test checks any of it. The row says what was searched for.
- **Not checked:** nobody opened the tests for this row. There are 0.

Rules used for every row:

- The check in the test was read and compared with the expected result. A matching test name was not enough.
- A test that checks only a helper, or only reads source text, is Partial when the row is about what a user sees or what a route does. Where a source check does cover a row, the row has a note.
- A missing screenshot or saved log is not a gap in the test. T40 still has to save the evidence for every row, including those covered by CI.
- Fake providers, local addresses and shortened time limits are normal in CI. They are noted where they matter. T40 repeats every row on the real candidate.
- "Missing" and "Nothing asserted" come from searching the names and code of 5,813 tests in `apps`, `packages` and `src`. A test that uses quite different words could have been missed.

Later rows stay listed and marked Later. They do not block launch. Only Daniel can move a row to Later.

## Where the tests ran

Each cited test file appears as passed in the log of its job. No cited test was skipped.

| Job                                                                     | Run                                                                                      | Commit                  |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------- |
| CI / Test (Node 25)                                                     | [52234448174](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52234448174) | `30dac41fd`             |
| CI / JSON state Postgres helper                                         | [52234448174](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52234448174) | `30dac41fd`             |
| CI / Dashboard Docker smoke                                             | [52234448174](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52234448174) | `30dac41fd`             |
| CI / Lint & format                                                      | [52234448174](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52234448174) | `30dac41fd`             |
| CI / ShellCheck & actionlint                                            | [52234448174](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52234448174) | `30dac41fd`             |
| Console anti-demo / Production empty-org anti-demo                      | [52234448135](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52234448135) | `30dac41fd`             |
| Regulated refusals / D6b dashboard/desktop wire                         | [52233924566](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52233924566) | `813263f07`             |
| Backup restore drill / E2E encrypted backup, restore & tombstone replay | [52233924501](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52233924501) | `813263f07`             |
| Helm templates / Helm template scripts                                  | [52233924496](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52233924496) | `813263f07`             |
| CI / WORM Postgres least-privilege app role                             | [52211622228](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52211622228) | `f3ba53f7a`             |
| CI / Supply chain (OSV + Trivy + SBOM)                                  | [52211622228](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/52211622228) | `f3ba53f7a`             |
| Native clients / Mobile test + store-check                              | [51703821638](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/51703821638) | `e62d65d14`             |
| TruffleHog / TruffleHog (git history)                                   | [51372743536](https://github.com/danielsmithdevelopment/ClawQL/actions/runs/51372743536) | weekly run, December 23 |

Jobs with an older commit run only when their files change. These were their latest finished runs on `main`.

Three things are **not** counted as coverage:

- **The Full behavioral matrix.** It last passed on December 16. All 11 scheduled runs since then failed. The December 26 and 27 runs stopped with an error inside the first script, `run-matrix.mjs`, so the later scripts never started.
- **The nightly browser specs** in `apps/dashboard/e2e-cloud/specs/nightly`. No workflow runs them.
- **The Stripe test clock workflow.** It has never been run.

## The launch journey on this `main`

Steps 1 to 21 are written in `apps/dashboard/e2e-cloud/journey/run.mjs`. "Journey step" in a row means what that step checks when it runs. **It has not run to the end on this `main`:** `signupOrg` throws at step 1. [#1972](https://github.com/danielsmithdevelopment/ClawQL/pull/1972) (T22) is meant to fix that and is not merged, so nothing on that branch is counted here. Pull requests run only the guards and a boot check.

## Three rows changed to match the product

On December 27, 2026, Daniel approved changing ACB-15, CTX-03 and DEL-03 in the test plan to match what the product does. The approval covers only these three rows. They were judged again here against the new wording.

## December 16 rows that did not pass

The saved run in `apps/dashboard/e2e-cloud/compose/behavioral-staging/matrix-run/baseline/run-results.json` had 198 passes, 6 failures, 6 blocked and 1 deferred. Those 13 rows are still in the plan.

| ID      | December 16                                                              | When   | Now     |
| ------- | ------------------------------------------------------------------------ | ------ | ------- |
| BILL-11 | blocked: Stripe live-mode prices were not readable                       | Launch | Partial |
| EVT-06  | deferred: one gateway replica, so two-replica JetStream was not observed | Launch | Partial |
| GW-09   | fail: unused-key flag, now Later (T47k)                                  | Later  | Manual  |
| GW-14   | fail: direct addresses did not show the expected unavailable text        | Launch | Partial |
| INF-13  | blocked: no control to remove an inference endpoint on that run          | Launch | Partial |
| OPS-01  | blocked: no production cluster deploy on that machine                    | Launch | Manual  |
| OPS-07  | blocked: alerts reaching a person not witnessed                          | Launch | Partial |
| OPS-08  | blocked: human support reply not witnessed                               | Launch | Manual  |
| OPS-09  | blocked: no published p95 or error-rate target on that run               | Launch | Partial |
| OPS-10  | fail: published packages could not install                               | Launch | Partial |
| SEC-12  | fail: Trivy secret findings in shipped OpenAPI examples                  | Launch | Partial |
| TEAM-18 | fail: edit approvers, now Later (T47j)                                   | Later  | Manual  |
| WEB-09  | fail: published docs did not lead from sign-up to a first MCP call       | Launch | Manual  |

## Every row

### Sign-up, sign-in and sessions

- **AUTH-01** · Launch · **Partial**. Expected: Checkout opens for the plan picked. No free plan or trial is offered.
  - Asserted: each pricing tier name maps to its Stripe plan id. `apps/www/src/lib/checkout-plan.test.ts`, test `maps pricing gateway tiers to Stripe plan ids`. Job: CI / Test (Node 25).
  - Asserted: the hosted self-serve checkout switch is false until prices are published. `apps/www/src/lib/self-serve-checkout-cta.test.ts`, test `keeps checkout disabled until hosted pricing is published`. Job: CI / Test (Node 25).
  - Missing: a Checkout session opening for each paid plan (the switch is off today), and proof that the pricing page offers no free plan or trial.
- **AUTH-02** · Launch · **Partial**. Expected: Lands signed in at the console with a new org; user is billing admin.
  - Asserted: provisioning creates an org whose buyer is billing admin, with an ORG_PROVISIONED audit entry. `packages/clawql-payments/src/provisioning/provision-org.test.ts`, test `provisions org-of-1 with billing_admin + API key orgId metadata`. Job: CI / Test (Node 25).
  - Missing: a Stripe test checkout that ends signed in at the console. Journey step 1 uses the internal plan and `signupOrg` throws.
- **AUTH-03** · Launch · **Manual**. Expected: Returns to pricing; no org or user created.
  - Nothing asserted. Searched for `cancel_url`, `cancelUrl`: 15 tests match and none asserts it. The matches only pass a cancel URL into Checkout; none cancels and then looks for an org, user or Stripe customer.
- **AUTH-04** · Launch · **Partial**. Expected: Signed in; lands on the requested page.
  - Asserted: the emailed link redirects to the requested page `/agent-chat`; a reused, expired or wrong link does not. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles magic link and password reset flows (mixed-case, email send failure, wrong/expired/reused token_hash, password update)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that the magic-link callback sets an httpOnly, Secure session cookie. Only the Google callback cookie is asserted.
- **AUTH-05** · Launch · **Covered by CI**. Expected: Success, then lockout or slowdown per the IdP settings.
  - Asserted: a correct password returns 200; repeated wrong ones return 401 and then 429 with retry-after, without locking out the owner or colleagues. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `normalizes Alice@Example.COM, blocks (email, attackerIp) without locking out ownerIp or office NAT colleagues, and ignores Supabase 503 outages`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **AUTH-06** · Launch · **Partial**. Expected: Email arrives; link works once; old password stops working.
  - Asserted: the reset request and callback work, the new password saves, a short one is refused, and a failed send is reported. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles magic link and password reset flows (mixed-case, email send failure, wrong/expired/reused token_hash, password update)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the email arriving, the reset link failing on second use, and the old password being refused afterwards.
- **AUTH-07** · Launch · **Partial**. Expected: Redirect to sign-in, then back to that page after sign-in.
  - Asserted: a signed-out `/profile` gets 307 to `/login` with a next value. `apps/dashboard/src/lib/managed/session-gate.wire.test.ts`, test `redirects /profile to /login when no session cookie`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: the next value is exactly the page that was asked for. `apps/dashboard/src/lib/managed/session-gate.test.ts`, test `redirects managed UI to /login when mock is off and no cookie`. Job: CI / Test (Node 25).
  - Missing: signing in and landing back on that page.
- **AUTH-08** · Launch · **Partial**. Expected: Always lands on a console page, never off-site.
  - Asserted: backslash, encoded backslash, tab and newline forms fall back to the default page. `apps/dashboard/src/lib/managed/auth-paths.test.ts`, test `rejects backslash, percent-encoded backslash, tab, and newline open redirects`. Job: CI / Test (Node 25).
  - Asserted: full foreign URLs and `//evil.com` fall back to the default page. `apps/dashboard/src/lib/managed/auth-paths.test.ts`, test `rejects absolute foreign URLs and protocol-relative hosts`. Job: CI / Test (Node 25).
  - Missing: a sign-in through the login or callback route with one of those values; only the shared `safeNextPath` helper is tested.
- **AUTH-09** · Launch · **Partial**. Expected: 401, no data.
  - Asserted: Agent Chat returns 401 when signed out. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `returns 401 for a signed-out caller before the hosted 409`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: the audit check refuses a signed-out caller. `apps/dashboard/src/app/api/managed/audit/audit-verify.wire.test.ts`, test `refuses unauthenticated requests`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: every other `/api/managed` route; nothing walks the list.
- **AUTH-10** · Launch · **Partial**. Expected: Session revoked at Supabase; refresh token unusable; back button shows sign-in.
  - Asserted: sign-out calls the Supabase logout with global scope and clears both cookies. `apps/dashboard/src/app/api/auth/logout/logout.wire.test.ts`, test `POST /api/auth/logout calls Supabase /auth/v1/logout then clears cookies`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the old refresh token being refused by a real identity provider, and the back button showing sign-in.
- **AUTH-11** · Launch · **Covered by CI**. Expected: 405 or redirect; no sign-out from a cross-site request.
  - Asserted: GET returns 405 and clears nothing. `apps/dashboard/src/app/api/auth/logout/logout.wire.test.ts`, test `GET /api/auth/logout returns 405 and does not clear cookies`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: POST without a console Origin returns 403 and keeps the cookies. `apps/dashboard/src/app/api/auth/logout/logout.wire.test.ts`, test `POST /logout without CSRF Origin is rejected and does not clear cookies`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a foreign Origin returns 403. `apps/dashboard/src/lib/managed/auth-csrf.test.ts`, test `rejects POST from foreign Origin`. Job: CI / Test (Node 25).
- **AUTH-12** · Launch · **Partial**. Expected: Token refreshes silently, or a clean redirect to sign-in.
  - Asserted: an expired token is refreshed, but only as part of signing out. `apps/dashboard/src/app/api/auth/logout/logout.wire.test.ts`, test `POST /api/auth/logout refreshes then revokes when access JWT is expired`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a refresh, or a clean redirect to sign-in, while someone keeps using the console.
- **AUTH-13** · Launch · **Partial**. Expected: Both listed with device and last-seen time.
  - Asserted: two browsers give two separate live sessions, each with a last-active time. `apps/dashboard/src/lib/managed/live/console-sessions.test.ts`, test `tracks distinct devices via cookie and lists lastActiveAt`. Job: CI / Test (Node 25).
  - Missing: the device name shown for each session.
- **AUTH-14** · Launch · **Partial**. Expected: Other device gets 401 on its next request.
  - Asserted: the ended device is marked as ended and fails the shared session check. `apps/dashboard/src/lib/managed/live/console-sessions.test.ts`, test `end-one ends the target (and other remotes) and audits`. Job: CI / Test (Node 25).
  - Missing: a request from that device to a real route returning 401.
- **AUTH-15** · Launch · **Partial**. Expected: Every other session dies; current one stays.
  - Asserted: the other session is marked as ended and fails the shared session check, and Supabase is called with scope others. `apps/dashboard/src/lib/managed/live/console-sessions.test.ts`, test `end-others marks remotes ended, calls Supabase scope=others, and 401s the ended device`. Job: CI / Test (Node 25).
  - Asserted: the current session still passes that check. `apps/dashboard/src/lib/managed/live/console-sessions.test.ts`, test `does not 401 the current JWT when an older ended row shares its session_id`. Job: CI / Test (Node 25).
  - Missing: requests to a real route from the ended devices and from the current one.
- **AUTH-16** · Launch · **Covered by CI**. Expected: Asked to sign in again; works right after.
  - Asserted: an org export with a stale sign-in is refused with `reauthentication_required`. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `enforces background job lifecycle, lastHeartbeatAt, 24-hour expiry (410 + cleanup), fresh sign-in on download, and cross-user/cross-org isolation`. Job: CI / Test (Node 25).
  - Asserted: the audit export returns 401 when sign-in is over 5 minutes old. `apps/dashboard/src/app/org/audit/export/audit-export.wire.test.ts`, test `refuses stale sign-in (> 5 minutes) with 401 reauthentication_required`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: starting an org delete 10 minutes after sign-in gives 401 "sign in again". `apps/dashboard/src/app/org/delete/org-delete.wire.test.ts`, test `refuses delete_challenge when sign-in is stale`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: starting the delete works straight after a fresh sign-in. `apps/dashboard/src/app/org/delete/org-delete.wire.test.ts`, test `issues delete_challenge after fresh sign-in + enrolled passkey`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a stale sign-in gets 401 on the export download, and a fresh one gets the file. `apps/dashboard/src/app/org/export/org-export.wire.test.ts`, test `supports background POST /org/export, status polling, 24h download link, member self-export, and strict access controls`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **AUTH-17** · Launch · **Manual**. Expected: Clear onboarding or error, never a blank or crashed page.
  - Nothing asserted. Searched for `org_required`, `no org.*(page|screen)`, `onboarding.*no org`: 2 tests match and none asserts it. `org-home.test.ts` only checks that a missing org raises `org_required`; no test renders a page for a user with no org.
- **AUTH-18** · Later · **Partial**. Expected: Works end to end or is clearly sales-only.
  - Asserted: an enterprise SSO start redirects to the provider with PKCE; wrong, expired and reused codes are refused. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles Google sign-in & enterprise SSO PKCE authorize + callback (valid, reused, expired, wrong, error)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a completed sign-in for a sales-assisted org, or SAML.
- **AUTH-19** · Launch · **Covered by CI**. Expected: Capitals work; the other two are refused with a clear message.
  - Asserted: a mixed-case address is normalised; a reused link says already used and an expired link says expired. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles magic link and password reset flows (mixed-case, email send failure, wrong/expired/reused token_hash, password update)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a mixed-case invited address is accepted and the reused link is refused. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles team invitation wire flow: mixed-case accept, wrong/reused/expired tokens, disposable domain block, email send failure rollback`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **AUTH-20** · Launch · **Partial**. Expected: Arrives from ontologiql.com, passes SPF, DKIM and DMARC, has a good plain text version. If it cannot be sent, the screen says so.
  - Asserted: every message is sent from noreply@ontologiql.com. `packages/clawql-payments/src/credits/transactional-email.test.ts`, test `defaults sender to ontologiql.com across all transactional helpers`. Job: CI / Test (Node 25).
  - Asserted: a failed send returns `email_send_failed` with a plain message. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles magic link and password reset flows (mixed-case, email send failure, wrong/expired/reused token_hash, password update)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: each email has a plain text version with no HTML in it. `packages/clawql-payments/src/credits/transactional-email.test.ts`, test `builds clean plain-text and escaped HTML for ${tc.label}`. Job: CI / Test (Node 25).
  - Missing: real delivery with SPF, DKIM and DMARC passing.
- **AUTH-21** · Launch · **Covered by CI**. Expected: Each item ticks itself only when really done; it can be closed.
  - Asserted: all five items start unticked, each ticks only after its real action, and the list can be dismissed. `apps/dashboard/src/lib/managed/live/onboarding-checklist.test.ts`, test `starts with zero synthetic checks for a brand-new admin org and ticks every step from real state`. Job: CI / Test (Node 25).
- **AUTH-22** · Launch · **Covered by CI**. Expected: Can chat at once with no setup.
  - Asserted: a new member completes a first chat turn with no setup because the org has a model key. `apps/dashboard/src/lib/managed/live/onboarding-checklist.test.ts`, test `gives a new member a shorter checklist and lets them chat immediately with zero setup when org has a model key`. Job: CI / Test (Node 25).
- **AUTH-23** · Launch · **Covered by CI**. Expected: Slowed or refused.
  - Asserted: throwaway domains get 400 and a burst from one IP gets 429. `packages/clawql-payments/src/provisioning/checkout-abuse.test.ts`, test `blocks disposable email domains and rate-limits bursts from one IP or plus-tagged base address`. Job: CI / Test (Node 25).
  - Asserted: password guessing gets 429. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `normalizes Alice@Example.COM, blocks (email, attackerIp) without locking out ownerIp or office NAT colleagues, and ignores Supabase 503 outages`. Job: Regulated refusals / D6b dashboard/desktop wire.

### Passkeys

- **PK-01** · Launch · **Partial**. Expected: Key listed; audit entry.
  - Asserted: a software authenticator enrolls and the key is then listed. `apps/dashboard/src/app/api/managed/security-keys/hosted-passkey.wire.test.ts`, test `enrolls a passkey on the configured console host and the stored credential works`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the audit entry for the enrolment.
- **PK-02** · Launch · **Partial**. Expected: Requires the first key; both listed.
  - Asserted: the second enrolment challenge is issued only after a gate that names the first key. `apps/dashboard/src/app/api/managed/security-keys/hosted-passkey.wire.test.ts`, test `enrolls a passkey on the configured console host and the stored credential works`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a second key without that gate is refused. `apps/dashboard/src/lib/managed/approve-webauthn.test.ts`, test `refuses additional enroll without an existing-passkey gate (BB2)`. Job: CI / Test (Node 25).
  - Missing: the second key finishing enrolment, and both being listed.
- **PK-03** · Launch · **Manual**. Expected: Refused; nothing stored.
  - Nothing asserted. Searched for `attestation`, `enroll_verify`: 20 tests match and none asserts it. Enrolment tests send only a valid attestation; none sends an invalid or replayed one.
- **PK-04** · Launch · **Partial**. Expected: Revoked key can no longer approve.
  - Asserted: a revoked credential is removed from the store. `apps/dashboard/src/lib/managed/approve-webauthn.test.ts`, test `revokeApproveCredentialEffect removes the credential from the store`. Job: CI / Test (Node 25).
  - Asserted: the revoke gate never offers the key being revoked. `apps/dashboard/src/app/api/managed/security-keys/security-keys.wire.test.ts`, test `revoke_verify with three keys + fresh auth_time → ok and audit`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: an approval attempted with the revoked key and refused.
- **PK-05** · Launch · **Partial**. Expected: Works within 5 minutes of sign-in; refused after.
  - Asserted: with a fresh sign-in the revoke works and is audited. `apps/dashboard/src/app/api/managed/security-keys/security-keys.wire.test.ts`, test `revoke_verify with three keys + fresh auth_time → ok and audit`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: the shared freshness check fails after 300 seconds. `apps/dashboard/src/lib/managed/approve-webauthn.test.ts`, test `accepts recent auth_time for first-key gating`. Job: CI / Test (Node 25).
  - Missing: the revoke itself being refused once the sign-in is older than 5 minutes.
- **PK-06** · Launch · **Partial**. Expected: Refused.
  - Asserted: the challenge leaves the key being revoked out of the allowed keys. `apps/dashboard/src/app/api/managed/security-keys/security-keys.wire.test.ts`, test `revoke_verify with three keys + fresh auth_time → ok and audit`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: what happens when that key's assertion is sent anyway, and the audit entry.
- **PK-07** · Launch · **Covered by CI**. Expected: Refused with "Add a replacement key first".
  - Asserted: 403 with the two-key rule and the text "replacement key first". `apps/dashboard/src/app/api/managed/security-keys/security-keys.wire.test.ts`, test `revoke_challenge with two keys → 403 two-key rule`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **PK-08** · Launch · **Manual**. Expected: Refused.
  - Nothing asserted. Searched for `revoke_challenge`, `revoke_verify`: 2 tests match and none asserts it. The revoke tests use each challenge once, at once; none reuses it or lets it expire.
- **PK-09** · Launch · **Partial**. Expected: Other admins notified; reset waits out the cancel window; user re-enrolls two keys.
  - Asserted: completing during the hold fails; after it, only that person's keys are removed. `apps/dashboard/src/lib/managed/live/passkey-recovery.test.ts`, test `clears only the subject after the hold, and refuses complete during the hold`. Job: CI / Test (Node 25).
  - Asserted: the request produces notices for others. `apps/dashboard/src/lib/managed/live/passkey-recovery.test.ts`, test `cancel during the hold leaves credentials in place`. Job: CI / Test (Node 25).
  - Missing: the notices being emailed to the other admins, and the user enrolling two new keys.
- **PK-10** · Launch · **Covered by CI**. Expected: Reset does not happen.
  - Asserted: the request becomes cancelled and the credential is still there. `apps/dashboard/src/lib/managed/live/passkey-recovery.test.ts`, test `cancel during the hold leaves credentials in place`. Job: CI / Test (Node 25).
- **PK-11** · Later · **Manual**. Expected: Control is not shown at launch. After launch: works (T47e).
  - Nothing asserted. Searched for `rename.*(passkey|credential|key)`: 1 test matches and does not assert it. No test looks for a passkey rename control.

### Name and web address

- **BRD-01** · Launch · **Partial**. Expected: Says Ontologiql. ClawQL appears only in approved places such as "built on ClawQL", package names and settings.
  - Asserted: the source of customer pages, emails, manifests and CLI help has no banned ClawQL wording. `scripts/check-customer-facing-wording.mjs`, line with `check:customer-facing-wording OK`. Job: CI / Lint & format.
  - Missing: rendered invoices and install icons.
- **BRD-02** · Launch · **Manual**. Expected: Only the redirect.
  - Nothing asserted. Searched for `cloud\.clawql\.com`: 18 tests match and none asserts it. Tests cover the redirect itself; none searches the running product. The website still defaults to the old address in `apps/www/src/lib/managed-console.ts` until #1925.
- **BRD-03** · Launch · **Covered by CI**. Expected: Lands on the same page at cloud.ontologiql.com.
  - Asserted: 308 to the same path and query on https://cloud.ontologiql.com. `apps/dashboard/src/lib/managed/legacy-cloud-host.test.ts`, test `sends an old page link to the same page on the new address`. Job: CI / Test (Node 25).
  - Asserted: every console page is recognised. `apps/dashboard/src/lib/managed/legacy-cloud-host.test.ts`, test `treats every dashboard page route as a known page`. Job: CI / Test (Node 25).
- **BRD-04** · Launch · **Covered by CI**. Expected: 410 with the new address; the key is not forwarded.
  - Asserted: 410, no Location, and the new origin in a header, so nothing is forwarded. `apps/dashboard/src/lib/managed/legacy-cloud-host.test.ts`, test `returns 410 for an old API address and forwards nothing`. Job: CI / Test (Node 25).
  - Asserted: `/mcp` at the old address also gives 410 and forwards nothing. `apps/dashboard/src/lib/managed/legacy-cloud-host.test.ts`, test `returns 410 for an old /mcp address and forwards nothing`. Job: CI / Test (Node 25).
- **BRD-05** · Launch · **Covered by CI**. Expected: The first works; the second is refused.
  - Asserted: a passkey enrolls on the configured host and works. `apps/dashboard/src/app/api/managed/security-keys/hosted-passkey.wire.test.ts`, test `enrolls a passkey on the configured console host and the stored credential works`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: 403 for a forged Host. `apps/dashboard/src/app/api/managed/security-keys/hosted-passkey.wire.test.ts`, test `refuses a passkey challenge with a forged Host header`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Note: The configured host in the test is a local one, not cloud.ontologiql.com.
- **BRD-06** · Launch · **Covered by CI**. Expected: Refuses to start.
  - Asserted: startup throws and names the setting. `apps/dashboard/src/lib/managed/hosted-startup.test.ts`, test `refuses to start hosted mode without CLAWQL_CONSOLE_ORIGIN`. Job: CI / Test (Node 25).

### Orgs, team invites and roles

- **TEAM-01** · Launch · **Partial**. Expected: Email arrives with a working link; invite shows as pending.
  - Asserted: the invite is pending and its accept link is on the console origin. `apps/dashboard/src/lib/managed/live/team.test.ts`, test `creates hashed live invites, enforces email match, and supports revoke`. Job: CI / Test (Node 25).
  - Missing: the email arriving.
- **TEAM-02** · Launch · **Covered by CI**. Expected: Max joins Org A as member.
  - Asserted: accepting with the invited address returns 200 for that org. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles team invitation wire flow: mixed-case accept, wrong/reused/expired tokens, disposable domain block, email send failure rollback`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: the accepted person is an active member. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `requires acceptor email to match the invite`. Job: CI / Test (Node 25).
- **TEAM-03** · Launch · **Covered by CI**. Expected: Refused: email mismatch.
  - Asserted: a different signed-in address gets 403 `email_mismatch`, and the right person can still accept afterwards. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles team invitation wire flow: mixed-case accept, wrong/reused/expired tokens, disposable domain block, email send failure rollback`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **TEAM-04** · Launch · **Covered by CI**. Expected: Second use refused.
  - Asserted: the second accept returns 400 `invite_already_used`. `apps/dashboard/src/app/api/auth/t34-auth-flows.wire.test.ts`, test `handles team invitation wire flow: mixed-case accept, wrong/reused/expired tokens, disposable domain block, email send failure rollback`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **TEAM-05** · Launch · **Covered by CI**. Expected: Refused: expired.
  - Asserted: an invite past its expiry is refused with `invite_expired`. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `caps invite TTL at 7 days and rejects expired tokens`. Job: CI / Test (Node 25).
- **TEAM-06** · Launch · **Covered by CI**. Expected: Refused: revoked.
  - Asserted: accepting a revoked invite is refused. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `refuses non-billing-admin creators and supports revoke`. Job: CI / Test (Node 25).
  - Asserted: the console team code also refuses a revoked invite. `apps/dashboard/src/lib/managed/live/team.test.ts`, test `creates hashed live invites, enforces email match, and supports revoke`. Job: CI / Test (Node 25).
- **TEAM-07** · Launch · **Partial**. Expected: Refused: billing admin only.
  - Asserted: a non-admin creating an invite fails with `not_billing_admin`. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `refuses non-billing-admin creators and supports revoke`. Job: CI / Test (Node 25).
  - Missing: the console API returning 403 and the button being disabled.
- **TEAM-08** · Launch · **Partial**. Expected: Refused.
  - Asserted: the shared ceiling check throws for a role above the inviter's. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `enforces role ceiling vs inviter`. Job: CI / Test (Node 25).
  - Missing: the invite request itself; only the helper is tested.
- **TEAM-09** · Launch · **Partial**. Expected: Refused with an upgrade message.
  - Asserted: adding members past the plan limit is refused. `packages/clawql-payments/src/credits/org-enterprise-next.test.ts`, test `enforces seat limits from plan / seatLimit`. Job: CI / Test (Node 25).
  - Missing: the invite step, where a full plan should offer an upgrade.
- **TEAM-10** · Launch · **Partial**. Expected: Both invites exist and both links work.
  - Asserted: two invites created at once are both stored. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `serializes concurrent creates so no invite is dropped`. Job: CI / Test (Node 25).
  - Missing: both links being accepted.
- **TEAM-11** · Launch · **Covered by CI**. Expected: Exactly one membership created.
  - Asserted: one accept wins, the other fails, and there is one active member. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `serializes concurrent accepts of the same link so addMember runs once`. Job: CI / Test (Node 25).
- **TEAM-12** · Launch · **Covered by CI**. Expected: Always the configured console origin, even with a forged Host header.
  - Asserted: the link uses the configured origin and ignores a forged one; with no origin set it refuses. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `builds accept URLs from CLAWQL_CONSOLE_ORIGIN and ignores forged Host outside development`. Job: CI / Test (Node 25).
- **TEAM-13** · Launch · **Partial**. Expected: Role updates; cannot exceed Ana's role.
  - Asserted: a billing admin changes a member to manager and the org record updates. `apps/dashboard/src/lib/managed/live/team.test.ts`, test `changes role with ceiling and refuses demoting the last billing admin`. Job: CI / Test (Node 25).
  - Missing: a role above the admin's own being refused on a role change, and the audit entry.
- **TEAM-14** · Launch · **Partial**. Expected: Max's API keys revoked, sessions ended, computers disconnected, pending invites he sent revoked. Ana is asked what to do with his private items.
  - Journey step 16 (`run.mjs`): after removal the session, API key and paired runner must all stop working within 30 seconds.
  - Asserted: keys are revoked and sessions ended. `apps/dashboard/src/lib/managed/live/team.test.ts`, test `remove revokes API keys and ends console sessions`. Job: CI / Test (Node 25).
  - Asserted: the computer is revoked. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `removed member's runner is revoked`. Job: CI / Test (Node 25).
  - Asserted: invites the person sent are revoked. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `revokes pending invites when the inviter leaves the org`. Job: CI / Test (Node 25).
  - Missing: Ana being asked what to do with his private items.
- **TEAM-15** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: removing the last billing admin fails. `apps/dashboard/src/lib/managed/live/team.test.ts`, test `remove revokes API keys and ends console sessions`. Job: CI / Test (Node 25).
  - Asserted: demoting the last billing admin fails. `apps/dashboard/src/lib/managed/live/team.test.ts`, test `changes role with ceiling and refuses demoting the last billing admin`. Job: CI / Test (Node 25).
- **TEAM-16** · Launch · **Partial**. Expected: Their pending invites are revoked.
  - Asserted: the invites are revoked when the inviter leaves the org. `packages/clawql-payments/src/credits/team-invites.test.ts`, test `revokes pending invites when the inviter leaves the org`. Job: CI / Test (Node 25).
  - Missing: the case in this row: the inviter stays but loses admin rights.
- **TEAM-17** · Launch · **Manual**. Expected: Each page shows only the selected org's data.
  - Nothing asserted. Searched for `switch_org`, `switchOrg`, `org-switch`, `selected org`: no test matches. No test switches one user between two orgs.
- **TEAM-18** · Later · **Manual**. Expected: Control is not shown at launch. After launch: works (T47j).
  - Nothing asserted. Searched for `approver.*(hidden|not shown)`, `edit approvers`: no test matches. No test looks for the edit-approvers control.

### Secrets in Vault and connections

- **VLT-01** · Launch · **Partial**. Expected: Authenticates to Vault (Kubernetes auth); refuses to start if Vault is required and unreachable.
  - Asserted: Vault login uses Kubernetes auth with no static token. `src/provider-vault/hashicorp-connection-secrets.test.ts`, test `logs in with Kubernetes auth and does not require a static token`. Job: CI / Test (Node 25).
  - Missing: the gateway refusing to start when Vault is required and unreachable.
- **VLT-02** · Launch · **Partial**. Expected: Secret written to Vault under Org A's path; never written to disk or logs.
  - Asserted: the saved file holds only an encrypted value, never the token. `apps/dashboard/src/lib/managed/live/connection-accounts.test.ts`, test `adds an encrypted account, returns lastFour only, and materializes for gateway`. Job: CI / Test (Node 25).
  - Missing: the secret being written under Org A's path in a real Vault, and a log scan.
- **VLT-03** · Launch · **Covered by CI**. Expected: Only the last 4 characters shown; full secret never returned to the browser.
  - Asserted: adding and listing return only the last four characters; the full secret is absent from the response. `apps/dashboard/src/lib/managed/live/connection-accounts.test.ts`, test `adds an encrypted account, returns lastFour only, and materializes for gateway`. Job: CI / Test (Node 25).
- **VLT-04** · Launch · **Partial**. Expected: Call succeeds using the Vault secret.
  - Asserted: the stored GitHub token is decrypted and handed to the gateway. `apps/dashboard/src/lib/managed/live/connection-accounts.test.ts`, test `adds an encrypted account, returns lastFour only, and materializes for gateway`. Job: CI / Test (Node 25).
  - Missing: a GitHub call made with it, and its audit entry.
- **VLT-05** · Launch · **Partial**. Expected: Each call succeeds. Google is not offered (see VLT-24).
  - Asserted: a Slack message call succeeds against a stub, with a token from the environment. `src/server.test.ts`, test `stdio callTool notify succeeds with CLAWQL_TEST_SLACK_FETCH_STUB (#136)`. Job: CI / Test (Node 25).
  - Missing: a call using a Slack secret saved by a connection, and one other OAuth provider.
- **VLT-06** · Launch · **Partial**. Expected: `state` tied to the session, PKCE used, redirect only to the console origin; tokens land in Vault.
  - Asserted: the callback is on the console origin. `apps/dashboard/src/lib/managed/live/connection-oauth-origin.test.ts`, test `builds the callback URL from CLAWQL_CONSOLE_ORIGIN`. Job: CI / Test (Node 25).
  - Asserted: the shared flow uses PKCE and exchanges the code. `packages/clawql-auth/src/oauth/flows.test.ts`, test `starts a PKCE flow and exchanges the code`. Job: CI / Test (Node 25).
  - Missing: state tied to the console session, and the tokens landing in Vault.
- **VLT-07** · Launch · **Partial**. Expected: Refused; nothing stored.
  - Asserted: the shared sign-in flow refuses an unknown state. `packages/clawql-auth/src/oauth/flows.test.ts`, test `rejects invalid state`. Job: CI / Test (Node 25).
  - Asserted: the shared sign-in flow refuses a second use of the same state. `packages/clawql-auth/src/oauth/flows.test.ts`, test `consumes state before token exchange (one-time)`. Job: CI / Test (Node 25).
  - Missing: the console's own callback route, and a check that nothing was stored.
- **VLT-08** · Launch · **Partial**. Expected: Refreshed on the server; call still succeeds.
  - Asserted: a token store in the auth package, which the console does not call, swaps a token that is about to expire for a new one. `packages/clawql-auth/src/oauth/token-store.test.ts`, test `refreshes proactively within 60s window`. Job: CI / Test (Node 25).
  - Missing: a new Vault version, and a provider call that works after expiry.
- **VLT-09** · Launch · **Partial**. Expected: New Vault version; next call uses it; old one unused.
  - Asserted: after a rotation the next lookup on another server returns the new secret. `apps/dashboard/src/lib/managed/live/two-server.postgres.integration.test.ts`, test `Connection secret rotate and delete on Server A immediately invalidates Server B cache with zero secret plaintext in Postgres`. Job: CI / JSON state Postgres helper.
  - Missing: a new Vault version, and a real GitHub call showing the old token is unused.
- **VLT-10** · Launch · **Partial**. Expected: Clear failure in the tool result and on the connection's status.
  - Asserted: when GitHub answers "Bad credentials" the repository list says to reconnect GitHub. `apps/dashboard/src/lib/managed/live/agent-chat-customer-keys.test.ts`, test `hosted repository listing returns an actionable reason when GitHub rejects the token`. Job: CI / Test (Node 25).
  - Missing: the tool result and the status on the connection.
- **VLT-11** · Launch · **Partial**. Expected: Vault secret deleted (all versions destroyed); later calls fail.
  - Asserted: after removal the account and its stored secret are gone. `apps/dashboard/src/lib/managed/live/connection-accounts.test.ts`, test `adds an encrypted account, returns lastFour only, and materializes for gateway`. Job: CI / Test (Node 25).
  - Missing: Vault returning 404 for every version, and a later call failing.
- **VLT-12** · Launch · **Manual**. Expected: Denied by Vault policy.
  - Nothing asserted. Searched for `vault.*(policy|403|denied)`: 5 tests match and none asserts it. No test in CI uses two org tokens against a real Vault policy.
- **VLT-13** · Launch · **Manual**. Expected: Refused: billing admin only.
  - Nothing asserted. Searched for `requireManagedAdminSession`, `connections.*403`: 2 tests match and none asserts it. The admin check is tested for local inference setup only. No test posts a connection as a member.
- **VLT-14** · Launch · **Partial**. Expected: Asked to sign in again.
  - Asserted: adding with a stale sign-in fails with `reauthentication_required`. `apps/dashboard/src/lib/managed/live/connection-accounts.test.ts`, test `requires a fresh sign-in to add`. Job: CI / Test (Node 25).
  - Missing: a refusal for a member who rotates a connection.
- **VLT-15** · Launch · **Covered by CI**. Expected: Contains connection names, never secrets.
  - Asserted: connection names stay and their access and refresh tokens never appear. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `strips secrets from API keys, connections, org credits, and runners`. Job: CI / Test (Node 25).
- **VLT-16** · Launch · **Partial**. Expected: Org's Vault path destroyed; included in the deletion certificate.
  - Asserted: after Org A is deleted, a Vault scan finds nothing of it. `apps/dashboard/src/lib/managed/live/t35-org-delete-canary.postgres.integration.test.ts`, test `populates EVERY live feature for Org A + surviving Org B, deletes Org A via runOrgAccountDeletionEffect, and proves ZERO unapproved leakage across Postgres, disk, Vault, and NATS while Org B stays 100% intact`. Job: CI / JSON state Postgres helper.
  - Missing: the Vault path being named in the deletion certificate.
- **VLT-17** · Launch · **Partial**. Expected: Call fails closed with a clear error; no secret served from cache past its TTL.
  - Asserted: the status page reports chat down when Vault is sealed. `apps/dashboard/src/app/api/status/status.route.test.ts`, test `flips chat to false when Vault is sealed (HTTP 503) while runnerConnections stays true`. Job: CI / Test (Node 25).
  - Missing: a tool call failing closed mid-call, and no secret served from cache past its lifetime.
- **VLT-18** · Launch · **Manual**. Expected: Every secret read and write we make appears in Vault's audit log.
  - Nothing asserted. Searched for `vault audit`, `audit device`: 1 test matches and does not assert it. No test reads a Vault audit log.
- **VLT-19** · Launch · **Partial**. Expected: Shows in Review; approval adds it; decline doesn't.
  - Asserted: a proposed source is parked and only the proposing org can read it. `src/mcp/memory-org-isolation.test.ts`, test `sources_propose parks under org A home; org B cannot read the pending proposal`. Job: CI / Test (Node 25).
  - Asserted: a new account is listed with a pending status. `apps/dashboard/src/lib/managed/live/connections.test.ts`, test `keeps agent-proposed pending sources in the list alongside registry providers`. Job: CI / Test (Node 25).
  - Missing: approval adding the source, and decline not adding it.
- **VLT-20** · Later · **Manual**. Expected: Control is not shown at launch. Key groups are Stage 2 (T19). Overrides come after launch (T47c).
  - Nothing asserted. Searched for `key group`, `per-operation override`: 6 tests match and none asserts it. No test looks for these controls.
- **VLT-21** · Later · **Manual**. Expected: Derived notes, embeddings and entity links expire and are gone from recall.
  - Nothing asserted. Searched for `workspace.*ttl`, `google.*ttl`: no test matches. No test ingests from a Google Workspace source.
- **VLT-22** · Later · **Manual**. Expected: Workspace-derived data is purged; erasure certificate and audit entry exist.
  - Nothing asserted. Searched for `workspace.*purge`, `google.*purge`, `disconnect.*purge`: no test matches. Disconnect tests cover token revocation, not purging data that came from the source.
- **VLT-23** · Later · **Manual**. Expected: Google connect is refused until the org’s client is saved; connect then uses that org’s client; secret never returned; another org’s client is never used.
  - Nothing asserted. Searched for `oauth client`, `client_id.*org`, `clientSecret`: 21 tests match and none asserts it. No test saves an org's own Google OAuth client.
- **VLT-24** · Launch · **Covered by CI**. Expected: No button anywhere, and the API refuses (T28).
  - Asserted: Google is not in the hosted catalogue. `apps/dashboard/src/lib/managed/live/google-connect-hosted.test.ts`, test `hides Google from the hosted catalog`. Job: CI / Test (Node 25).
  - Asserted: enable, add and OAuth start are all refused. `apps/dashboard/src/lib/managed/live/google-connect-hosted.test.ts`, test `refuses hosted Google enable, account add, and OAuth start through the API layer`. Job: CI / Test (Node 25).
- **VLT-25** · Launch · **Partial**. Expected: All refused; Org A's service receives nothing.
  - Journey step 11 (`run.mjs`): Org B asks for Org A's connection by id and must be refused.
  - Missing: every other path that uses a stored credential, and Org A's service receiving nothing.

### API keys, gateway and MCP clients

- **GW-01** · Launch · **Partial**. Expected: Full key shown once; afterwards only its prefix.
  - Journey step 2 (`run.mjs`): a key is issued and used.
  - Asserted: issuing returns the secret and the key is then listed by id and name. `apps/dashboard/src/lib/managed/live/keys.test.ts`, test `issues and lists keys against a temp store`. Job: CI / Test (Node 25).
  - Missing: the later list showing only the prefix and never the secret.
- **GW-02** · Launch · **Manual**. Expected: Matches the org's gateway.
  - Nothing asserted. Searched for `gateway.*url.*(home|connections)`, `publicGateway`: 1 test matches and does not assert it. `console-origin.test.ts` checks how the gateway address is resolved, not the address copied from Home or Connections.
- **GW-03** · Launch · **Manual**. Expected: Tools list loads.
  - Nothing asserted. Searched for `chatgpt.*tools/list`, `chatgpt`: 16 tests match and none asserts it. Needs a real ChatGPT connection.
- **GW-04** · Launch · **Manual**. Expected: Tools list loads in each.
  - Nothing asserted. Searched for `claude.*tools/list`, `cursor.*tools/list`: no test matches. Needs real Claude and Cursor clients.
- **GW-05** · Launch · **Manual**. Expected: Result returned; audit entry names the client and tool.
  - Nothing asserted. Searched for `clientInfo`, `client name.*audit`: 14 tests match and none asserts it. No test runs a read tool from each client and checks the client name in the audit entry.
- **GW-06** · Launch · **Partial**. Expected: Refused with a clear reason.
  - Asserted: a key with only search scope is denied data, memory-read, document and sandbox tools. `src/mcp/atr-tool-scope.test.ts`, test `virtual-key scopes get narrow core tools only`. Job: CI / Test (Node 25).
  - Missing: a tool call through `/mcp` returning that refusal with a reason, and its audit entry.
- **GW-07** · Launch · **Partial**. Expected: 401, no tools listed.
  - Asserted: no key on `/mcp` gives 401. `src/server-http.test.ts`, test `POST /mcp returns 401 when CLAWQL_AUTH_MODE=apiKey and key is missing`. Job: CI / Test (Node 25).
  - Asserted: a wrong key is rejected. `src/composition/gateway-auth-new-org.test.ts`, test `returns the same error as before for a wrong key`. Job: CI / Test (Node 25).
  - Missing: Org B's key against Org A's gateway address.
- **GW-08** · Launch · **Covered by CI**. Expected: 401 within seconds.
  - Asserted: a revoked key is refused on the very next request. `src/composition/gateway-auth-new-org.test.ts`, test `refuses org B's key on the next request after revoke`. Job: CI / Test (Node 25).
  - Asserted: both gateways return 401 straight after the revoke. `src/http/two-gateway.postgres.integration.test.ts`, test `alternates authenticated requests across Gateway A and Gateway B, shares immediate revocation, emits /metrics, and deduplicates EVT-06 events once-only`. Job: CI / JSON state Postgres helper.
- **GW-09** · Later · **Manual**. Expected: Flagged on Home (T47k, after launch).
  - Nothing asserted. Searched for `unused.*key`, `key.*unused`, `30 days`: 2 tests match and none asserts it. No test covers the unused-key flag.
- **GW-10** · Launch · **Partial**. Expected: Call refused; reason shown in activity.
  - Asserted: the call is blocked and the reason says "restricted folder". `packages/clawql-api/src/governance/native-tool-gate.test.ts`, test `refuses a restricted policy folder before mandate parking`. Job: CI / Test (Node 25).
  - Missing: the reason shown in activity.
- **GW-11** · Launch · **Manual**. Expected: 429 with retry info; normal again after.
  - Nothing asserted. Searched for `gateway.*(429|rate)`, `/mcp.*429`: 1 test matches and does not assert it. Rate-limit tests cover the console and webhooks, not a burst on `/mcp`.
- **GW-12** · Launch · **Manual**. Expected: Client gets a clean error and reconnects; no duplicate side effects.
  - Nothing asserted. Searched for `restart.*gateway`, `gateway.*restart`: 2 tests match and none asserts it. The only matches are nightly specs that no workflow runs.
- **GW-13** · Launch · **Covered by CI**. Expected: Shows console, gateway and billing webhooks; reflects a forced gateway outage.
  - Asserted: the status route reports console parts and the gateway. `apps/dashboard/src/app/api/status/status.route.test.ts`, test `reports chat, runnerConnections, and gateway healthy when live probes pass`. Job: CI / Test (Node 25).
  - Asserted: a part turns false when what it depends on is down. `apps/dashboard/src/app/api/status/status.route.test.ts`, test `flips chat and runnerConnections to false when Postgres state store is unreachable`. Job: CI / Test (Node 25).
  - Asserted: the status page lists the console, chat, gateway, runner connections and billing. `packages/clawql-observability/src/status-page/server.test.ts`, test `reports all 5 subsystems (console, chat, gateway, runner_connections, billing) operational when product is healthy`. Job: CI / Test (Node 25).
  - Asserted: with every part down, each one, including the gateway, is shown as an outage. `packages/clawql-observability/src/status-page/server.test.ts`, test `stays UP and serves HTML + JSON reporting major_outage when the entire product is down`. Job: CI / Test (Node 25).
  - Note: The gateway outage is tested together with the other parts, not alone.
- **GW-14** · Launch · **Partial**. Expected: Not in the sidebar. The address shows "This page is not available", never "Coming soon" (T28).
  - Asserted: the three pages are not in the sidebar list. `apps/dashboard/src/lib/managed/nav.test.ts`, test `shows Agent Chat and Sessions; hides Gateway, Automations, and Skills`. Job: CI / Test (Node 25).
  - Asserted: each page's source uses the "This page is not available" component, which never says "coming soon". `apps/dashboard/src/lib/managed/unfinished-controls.scan.test.ts`, test `direct URLs for hidden launch pages show the unavailable copy`. Job: CI / Test (Node 25).
  - Missing: opening the three addresses in a browser.
- **GW-15** · Launch · **Covered by CI**. Expected: Works at once, without a restart (T03).
  - Asserted: a key for an org created after the first request works at once, with that org's claims. `src/composition/gateway-auth-new-org.test.ts`, test `accepts org B's key created after the first request and returns org B claims`. Job: CI / Test (Node 25).
- **GW-16** · Launch · **Partial**. Expected: Refused by both within 2 seconds, with the old key files still on disk (T29).
  - Asserted: both gateways refuse a revoked key on their next request. `src/http/two-gateway.postgres.integration.test.ts`, test `alternates authenticated requests across Gateway A and Gateway B, shares immediate revocation, emits /metrics, and deduplicates EVT-06 events once-only`. Job: CI / JSON state Postgres helper.
  - Missing: the case in this row: the old key files still on disk. The test deletes them first.
- **GW-17** · Launch · **Covered by CI**. Expected: Old and new keys work; revoked keys stay revoked.
  - Asserted: the migrated key and a new key work, and a revoked key is refused. `src/onboarding/state-cli.test.ts`, test `after migrate and deleting old JSON files, new API key works, revoked API key is refused, and sign-in works`. Job: CI / JSON state Postgres helper.

### Inference

- **INF-01** · Launch · **Manual**. Expected: Endpoint listed with its model; credentials stored in Vault.
  - Nothing asserted. Searched for `inference.*(vault|credential).*endpoint`, `register.*httpsUrl`: 4 tests match and none asserts it. Register tests store an address for a local endpoint; none checks credentials in Vault.
- **INF-02** · Launch · **Covered by CI**. Expected: Valid answer.
  - Asserted: `/v1/chat/completions` returns a valid completion. `packages/clawql-inference/src/api/server.test.ts`, test `serves healthz and OpenAI-compatible chat completions`. Job: CI / Test (Node 25).
  - Note: Upstream is a fake provider.
- **INF-03** · Launch · **Manual**. Expected: Answers use the earlier turns; the full conversation is shown.
  - Nothing asserted. Searched for `three prompts`, `earlier turns`, `multi-turn`: 1 test matches and does not assert it. History is tested in Agent Chat, not on `/v1/chat/completions`.
- **INF-04** · Launch · **Partial**. Expected: Tokens stream; final message matches.
  - Asserted: role, content and finish chunks are sent in order. `packages/clawql-inference/src/api/effect/sse-stream.test.ts`, test `emits role, content, and finish chunks in order`. Job: CI / Test (Node 25).
  - Missing: the joined text matching the non-streamed answer.
- **INF-05** · Launch · **Manual**. Expected: Exactly 3 calls; tokens in and out match the responses.
  - Nothing asserted. Searched for `usage page`, `exactly 3 calls`: 1 test matches and does not assert it. No test makes three calls and reads the Usage page.
- **INF-06** · Launch · **Partial**. Expected: Cost of the 3 calls matches the price list; Home and Usage agree.
  - Asserted: Home and Usage compute the same figure from the same snapshot. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `matches Usage page percentage math and labels from the same snapshot fields`. Job: CI / Test (Node 25).
  - Missing: the cost of real calls matching the price list.
- **INF-07** · Launch · **Manual**. Expected: 3 entries with model, tokens, actor and key.
  - Nothing asserted. Searched for `inference.*audit`, `audit.*tokens`: 1 test matches and does not assert it. No test makes three calls and checks model, tokens, actor and key in the audit.
- **INF-08** · Launch · **Partial**. Expected: The invoice has only what the pricing page lists. Usage on the customer's own model key is not charged (T33).
  - Asserted: model usage is never sent to Stripe as billable. `packages/clawql-payments/src/stripe/meter-report.test.ts`, test `reportInferenceMeterUsageIfEnabled does not bill model usage`. Job: CI / Test (Node 25).
  - Missing: an invoice at the end of a cycle. The Stripe test clock workflow has never been run.
- **INF-09** · Launch · **Partial**. Expected: Clear errors; no charge; failures audited.
  - Asserted: an unknown model gives a 400 with a clear error type, on `/v1/decisions`. `packages/clawql-inference/src/decision/openai-sdk-conformance.test.ts`, test `raises APIError for unknown models (OpenAI error shape)`. Job: CI / Test (Node 25).
  - Missing: the same on `/v1/chat/completions`, an oversized prompt, a provider timeout, no charge, and the audit.
- **INF-10** · Launch · **Manual**. Expected: Org A's usage and spend unchanged.
  - Nothing asserted. Searched for `org B.*usage`, `usage.*org B`: no test matches. No test has Org B call its own endpoint and re-reads Org A's usage.
- **INF-11** · Launch · **Partial**. Expected: Forecast and budget shown correctly; no hard stop promised.
  - Asserted: the monthly budget is saved and read back. `apps/dashboard/src/lib/managed/live/usage-limits.test.ts`, test `persists and reloads Dashboard/usage-limits.json (monthly budget only)`. Job: CI / Test (Node 25).
  - Asserted: an old hard-stop setting is never claimed to be live. `apps/dashboard/src/lib/managed/live/usage-limits.test.ts`, test `ignores legacy hardStop/teamBudgets fields on read without claiming them live`. Job: CI / Test (Node 25).
  - Missing: forecast and budget shown correctly once spend passes the budget.
- **INF-12** · Launch · **Partial**. Expected: Handled per IFC policy (blocked or labelled).
  - Asserted: a prompt holding a secret is refused before any provider call. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `refuses a message that contains a secret before calling the provider`. Job: CI / Test (Node 25).
  - Asserted: a prompt holding a note marked as tainted is blocked. `packages/clawql-inference/src/api/openai-compat.ifc.test.ts`, test `blocks tainted memory labels`. Job: CI / Test (Node 25).
  - Asserted: a prompt that asks the model to repeat a secret is blocked. `packages/clawql-inference/src/api/openai-compat.ifc.test.ts`, test `blocks a prompt that asks the model to repeat a secret`. Job: CI / Test (Node 25).
  - Missing: an audit entry for the blocked prompt.
- **INF-13** · Launch · **Partial**. Expected: Calls fail cleanly; credentials removed from Vault.
  - Asserted: after removal the next resolve, probe and completion fail with a clear message. `apps/dashboard/src/lib/managed/live/local-inference-remove.test.ts`, test `fails the next local resolve, probe, handoff, and completion with the removed message`. Job: CI / Test (Node 25).
  - Missing: credentials being removed from Vault.
- **INF-14** · Launch · **Covered by CI**. Expected: Refused: admin only (T06).
  - Asserted: install returns 403 and stores nothing. `apps/dashboard/src/app/api/managed/local-inference/local-inference-admin.wire.test.ts`, test `returns 403 when a member tries to install`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: mesh setup and register return 403 and store nothing. `apps/dashboard/src/app/api/managed/local-inference/local-inference-admin.wire.test.ts`, test `returns 403 when a member tries mesh setup or register`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **INF-15** · Launch · **Partial**. Expected: Our server runs nothing. The page shows a command for the customer's own computer. A Tailscale key is not accepted.
  - Asserted: a request with a Tailscale key fails, one without gets a `tailscale up` command to run, and no process starts. `apps/dashboard/src/lib/managed/live/local-inference-hosted-guard.test.ts`, test `hosted mesh setup never calls spawn, exec, or execFile`. Job: CI / Test (Node 25).
  - Asserted: the hardware probe is refused before any process starts. `apps/dashboard/src/lib/managed/live/local-inference-hosted-guard.test.ts`, test `hosted hardware probe refuses before any process starts`. Job: CI / Test (Node 25).
  - Missing: the page showing that command.

### Memory

- **MEM-01** · Launch · **Partial**. Expected: All three appear in Memory with titles and dates.
  - Asserted: an uploaded PDF is saved and found by console search. `apps/dashboard/src/lib/managed/live/memory-upload.test.ts`, test `upload PDF fixtures → search finds extracted body (MEM-04)`. Job: CI / Test (Node 25).
  - Asserted: several files upload in one request and are listed. `apps/dashboard/src/app/api/managed/documents/documents.wire.test.ts`, test `supports multi-file upload, job status/cancel, paginated GET, and full DELETE`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a PDF, a Markdown file and a text file together, each listed with title and date.
- **MEM-02** · Launch · **Partial**. Expected: Both appear alongside the uploads, in the same org.
  - Asserted: a note saved with `memory_ingest` is recalled by the same org. `src/mcp/memory-org-isolation.test.ts`, test `org A can recall a note org A ingested`. Job: CI / Test (Node 25).
  - Missing: the note showing in the console next to uploaded files.
- **MEM-03** · Launch · **Partial**. Expected: Over 50 MB or an unsupported type: refused with a clear message; nothing stored (T44).
  - Asserted: a file over the limit fails with `file_too_large`. `apps/dashboard/src/lib/managed/live/memory-upload.test.ts`, test `refuses oversize uploads`. Job: CI / Test (Node 25).
  - Asserted: an unsupported file in a batch is rejected while the others are accepted. `apps/dashboard/src/app/api/managed/documents/documents.wire.test.ts`, test `supports multi-file upload, job status/cancel, paginated GET, and full DELETE`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that nothing is stored for the refused file.
- **MEM-04** · Launch · **Partial**. Expected: Answer cites document 2.
  - Asserted: console search returns the one document that holds the fact. `apps/dashboard/src/lib/managed/live/memory-upload.test.ts`, test `upload PDF fixtures → search finds extracted body (MEM-04)`. Job: CI / Test (Node 25).
  - Missing: a chat or MCP answer that cites that document.
- **MEM-05** · Launch · **Manual**. Expected: Answer combines both and cites both.
  - Nothing asserted. Searched for `both documents`, `two documents`: no test matches. No test asks a question that needs two documents.
- **MEM-06** · Launch · **Manual**. Expected: Says nothing found; no made-up answer.
  - Nothing asserted. Searched for `nothing found`, `no results`, `not in memory`: 1 test matches and does not assert it. Recall tests check that a fact is absent for the wrong org or person, not what is said when nothing matches.
- **MEM-07** · Launch · **Covered by CI**. Expected: Matching notes listed.
  - Asserted: searching for text in a note returns that note. `apps/dashboard/src/lib/managed/live/memory-upload.test.ts`, test `upload → search → erase → certificate (live org vault)`. Job: CI / Test (Node 25).
- **MEM-08** · Launch · **Covered by CI**. Expected: Recall returns the edited fact, not the old one.
  - Asserted: the saved note has the new text and not the old. `packages/clawql-memory/src/edit/memory-edit.test.ts`, test `replaces a unique string and emits MEMORY_EDITED with hashes only`. Job: CI / Test (Node 25).
  - Asserted: after a note's file changes, recall returns the new text and not the old. `packages/clawql-memory/src/recall/lexical-index.cache.test.ts`, test `external in-place edit in a subfolder misses cache and recall shows new text`. Job: CI / Test (Node 25).
  - Note: The edit tool and the recall are two tests. No single test does both.
- **MEM-09** · Launch · **Partial**. Expected: Write waits in Review; lands only after approval.
  - Asserted: the write is blocked when the org asks for approval. `packages/clawql-api/src/governance/native-tool-gate.test.ts`, test `parks memory_ingest when org policy requires memory approval`. Job: CI / Test (Node 25).
  - Missing: the item showing in Review, and the note landing after approval.
- **MEM-10** · Launch · **Manual**. Expected: Note never appears.
  - Nothing asserted. Searched for `declin.*memory`, `memory.*declin`: no test matches. No test declines a parked memory write.
- **MEM-11** · Launch · **Partial**. Expected: Note shows its taint label; flows follow IFC policy.
  - Asserted: an uploaded note carries the taint labels and shows the "Tainted" badge. `apps/dashboard/src/lib/managed/live/memory-upload.test.ts`, test `upload → search → erase → certificate (live org vault)`. Job: CI / Test (Node 25).
  - Asserted: a session that read it needs approval before write or send tools. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `wraps prompt-injected untrusted notes as quoted data and taints session IFC to gate write/send tools`. Job: CI / Test (Node 25).
  - Missing: a shared-drive source; the test uses an upload.
- **MEM-12** · Launch · **Manual**. Expected: Behaves per the chosen rule (visible with badge).
  - Nothing asserted. Searched for `restricted.*(badge|visible|label)`: 2 tests match and none asserts it. `memory-vault.test.ts` checks that labels stay visible and that a tainted note gets a "Tainted" badge. No test opens a note with a restricted label.
- **MEM-13** · Launch · **Covered by CI**. Expected: Gone from list, search and recall.
  - Asserted: deleting a document removes its note file and it no longer appears in search. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `handles scanned PDF without Docling honestly and with self-hosted Docling OCR + scan page pictures + delete cleanup`. Job: CI / Test (Node 25).
  - Asserted: the list has one item fewer after the delete. `apps/dashboard/src/app/api/managed/documents/documents.wire.test.ts`, test `supports multi-file upload, job status/cancel, paginated GET, and full DELETE`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: `memory_recall` no longer returns the note, even with a warm cache. `packages/clawql-memory/src/recall/lexical-index.incremental.test.ts`, test `erase after warm recall stays warm and drops the note`. Job: CI / Test (Node 25).
- **MEM-14** · Launch · **Covered by CI**. Expected: Certificate issued; content gone from disk and `memory.db`; recall finds nothing.
  - Asserted: a certificate is issued and search no longer finds the note. `apps/dashboard/src/lib/managed/live/memory-upload.test.ts`, test `upload → search → erase → certificate (live org vault)`. Job: CI / Test (Node 25).
  - Asserted: `memory_recall` finds nothing after the erase. `apps/dashboard/src/lib/managed/live/memory-org-isolation.test.ts`, test `two erases at the same time in two orgs each remove only their own data`. Job: CI / Test (Node 25).
  - Asserted: the erased text is gone from the notes folder, `memory.db` and the entity links. `packages/clawql-memory/src/erase/erase.test.ts`, test `removes content from vault, memory.db, and ontology without git when crypto-shred off`. Job: CI / Test (Node 25).
- **MEM-15** · Launch · **Covered by CI**. Expected: Nothing returned and nothing changed, on every path (T02).
  - Asserted: recall by Org B finds nothing. `src/mcp/memory-org-isolation.test.ts`, test `org B must not recall a note org A ingested when both share CLAWQL_OBSIDIAN_VAULT_PATH`. Job: CI / Test (Node 25).
  - Asserted: edit and read-around are refused and the note is unchanged. `src/mcp/memory-org-isolation.test.ts`, test `memory_edit and read_around as org B on org A's note path are refused`. Job: CI / Test (Node 25).
  - Asserted: MCP search does not show it. `src/mcp/memory-org-isolation.test.ts`, test `search as org B does not surface org A vault note text`. Job: CI / Test (Node 25).
  - Asserted: in the console, each org's list holds only its own notes. `apps/dashboard/src/lib/managed/live/memory-vault.test.ts`, test `partitions Memory/ so org B cannot see org A notes (CC1)`. Job: CI / Test (Node 25).
- **MEM-16** · Launch · **Partial**. Expected: "Showing first 500 notes" shown; search still finds later ones.
  - Asserted: the list stops at 500 and the text is "Showing first 500 notes". `apps/dashboard/src/lib/managed/live/memory-vault.test.ts`, test `caps at ${MEMORY_VIEWER_MAX_NOTES} notes and reports capped`. Job: CI / Test (Node 25).
  - Missing: search still finding a note after the first 500.
- **MEM-17** · Launch · **Manual**. Expected: Memory intact.
  - Nothing asserted. Searched for `restart.*recall`, `recall.*restart`: no test matches. No test restarts the gateway and recalls.
- **MEM-18** · Launch · **Covered by CI**. Expected: Found. The key must have an allowed provider set (POL-06).
  - Journey step 5 (`run.mjs`): a key marked with an allowed provider recalls the uploaded PDF, and a key with none gets `withheld`.
  - Asserted: a console upload is found by `memory_recall` for the same org. `apps/dashboard/src/lib/managed/live/memory-org-isolation.test.ts`, test `uploadManagedMemoryFileEffect for org A is found by memory_recall as org A and not as org B`. Job: CI / Test (Node 25).
  - Asserted: the text is released only when the key records an allowed provider. `packages/clawql-memory/src/recall/document-release.test.ts`, test `releases the document when the key records an allowed provider`. Job: CI / Test (Node 25).
- **MEM-19** · Launch · **Partial**. Expected: All refused; never falls back to a shared folder.
  - Asserted: every memory tool refuses with no org, and no shared folder is used. `src/mcp/memory-org-isolation.test.ts`, test `every memory tool refuses when the request has no org`. Job: CI / Test (Node 25).
  - Asserted: `memory_ingest` refuses `../org-a`. `src/mcp/memory-org-isolation.test.ts`, test `refuses org id ../org-a`. Job: CI / Test (Node 25).
  - Missing: the other memory tools with `../org-a`.
- **MEM-20** · Launch · **Covered by CI**. Expected: No result crosses over.
  - Asserted: each org finds its own note and never the other's across 50 mixed saves and recalls. `src/mcp/memory-org-isolation.test.ts`, test `50 mixed parallel calls from two orgs do not cross over`. Job: CI / Test (Node 25).
- **MEM-21** · Launch · **Covered by CI**. Expected: The second save works; no lock is left behind (T29).
  - Asserted: one process is killed mid-save; the second saves cleanly and the lock file is gone. `packages/clawql-memory/src/vault/vault-lock-takeover.test.ts`, test `reclaims .clawql-vault-write.lock when Server 1 is SIGKILLed mid-save so Server 2 saves cleanly`. Job: CI / Test (Node 25).
  - Note: The test kills a process that holds the lock, not a whole gateway.
- **MEM-22** · Launch · **Partial**. Expected: Nothing found.
  - Asserted: cache and audit entries stay with Org A. `src/mcp/memory-org-isolation.test.ts`, test `org B cannot read cache or audit entries org A stored`. Job: CI / Test (Node 25).
  - Asserted: schedule jobs of another org are not returned. `src/mcp/memory-org-isolation.test.ts`, test `schedule jobs org A creates are invisible to org B when CLAWQL_SCHEDULE_DB_PATH is shared`. Job: CI / Test (Node 25).
  - Asserted: external knowledge of another org is not returned. `src/mcp/memory-org-isolation.test.ts`, test `ingest_external_knowledge as org A is invisible to org B`. Job: CI / Test (Node 25).
  - Missing: a list showing that these are all the MCP tools that store data.

### Documents

- **DOC-01** · Launch · **Partial**. Expected: The source opens page 2 with the passage highlighted.
  - Journey step 4 (`run.mjs`): the answer has the page-2 word and a page-2 marker.
  - Asserted: the saved source is page 2 and its link carries the page and passage. `apps/dashboard/src/lib/managed/live/t16-attach-documents.test.ts`, test `extracts a 3-page PDF keeping line breaks, links answers on page 2 to page 2, strips page markers before model, and survives reload`. Job: CI / Test (Node 25).
  - Asserted: the passage matcher finds the right text items. `apps/dashboard/src/lib/managed/live/t16-attach-documents.test.ts`, test `matches passage highlights on PDF text items, handles missing passages cleanly, and never uses the word verified`. Job: CI / Test (Node 25).
  - Missing: the document opening in a browser at page 2 with the passage highlighted. `pdf-source-viewer.spec.ts` checks this in Chromium, but no workflow runs it.
- **DOC-02** · Launch · **Partial**. Expected: Answered, marked "Read from a scan. Check the original.", and the source shows the page picture.
  - Journey step 12 (`run.mjs`): an image-only scan is answered with its word and a page source, and the page picture is served.
  - Asserted: the upload carries the "Read from a scan" notice and stores a page picture. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `handles scanned PDF without Docling honestly and with self-hosted Docling OCR + scan page pictures + delete cleanup`. Job: CI / Test (Node 25).
  - Missing: the notice shown on the answer, and the source opening the page picture.
- **DOC-03** · Launch · **Partial**. Expected: A correct answer, and a source that opens the right heading, sheet and row, slide or picture.
  - Journey step 12 (`run.mjs`): a Word file is answered with its word and a heading source.
  - Asserted: sources name the Word heading, the Excel sheet and row, and the slide. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `supports PDF, Word, Excel, PowerPoint, PNG, JPEG, TIFF, Markdown, and text up to 50 MB with exact location markers`. Job: CI / Test (Node 25).
  - Missing: correct answers for Excel, PowerPoint and pictures, and each source opening at that place.
- **DOC-04** · Launch · **Manual**. Expected: Sources match the originals.
  - Nothing asserted. Searched for `customer.*scan`: no test matches. Daniel compares sources with real originals. Daniel runs it.
- **DOC-05** · Launch · **Covered by CI**. Expected: An honest status for each, naming pages not read; never "ready" with no text.
  - Asserted: a scan is "Needs text recognition" with its unread pages listed. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `handles scanned PDF without Docling honestly and with self-hosted Docling OCR + scan page pictures + delete cleanup`. Job: CI / Test (Node 25).
  - Asserted: 500 of 501 pages are read and the notice says so. `apps/dashboard/src/lib/managed/live/t16-attach-documents.test.ts`, test `handles a 501-page PDF by reading up to the 500-page limit and reporting which pages were read`. Job: CI / Test (Node 25).
  - Asserted: damaged and password-protected files are refused with a clear reason. `apps/dashboard/src/lib/managed/live/t16-attach-documents.test.ts`, test `rejects corrupt PDFs and password-protected PDFs cleanly without crashing`. Job: CI / Test (Node 25).
- **DOC-06** · Launch · **Covered by CI**. Expected: Nothing runs, no request is made, limits hold.
  - Asserted: zip bombs are refused by unpacked size or ratio, and a file with a macro and outside link makes no request. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `rejects damaged files, passwords, zip bombs, and blocks macros + external links with 0 HTTP requests`. Job: CI / Test (Node 25).
- **DOC-07** · Launch · **Covered by CI**. Expected: They finish; none is lost or read twice.
  - Asserted: a job whose server stopped is taken back and finishes; a job still held is not taken twice. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `recovers jobs across server restart, caps retries at 2, supports cancel + retry, and preserves private/local-only`. Job: CI / Test (Node 25).
  - Asserted: a second server finishes the job, and a live lease cannot be stolen. `apps/dashboard/src/lib/managed/live/t44-two-server.postgres.integration.test.ts`, test `shares staging bytes across separate-disk servers, enforces leases, isolates orgs via RLS, and schedules fairly`. Job: CI / JSON state Postgres helper.
- **DOC-08** · Launch · **Partial**. Expected: Ana's answer is not held up; failures can be retried.
  - Asserted: another person's file is read ahead of a 500-file batch. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `fairly schedules User B ahead of User A's 500-file batch and handles 10,000 documents paginated`. Job: CI / Test (Node 25).
  - Asserted: a failed job can be retried. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `recovers jobs across server restart, caps retries at 2, supports cancel + retry, and preserves private/local-only`. Job: CI / Test (Node 25).
  - Missing: a chat question asked during the batch, with its time.
- **DOC-09** · Launch · **Covered by CI**. Expected: 404.
  - Asserted: Org B gets 404 for the original's address. `apps/dashboard/src/app/api/managed/documents/original/original.wire.test.ts`, test `serves original PDF to owner with safe headers, returns 404 to org B and non-owner admin on private doc`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **DOC-10** · Launch · **Partial**. Expected: Original, text, page pictures and index entries are gone; recall finds nothing.
  - Asserted: the original, page picture, note and search result are gone. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `handles scanned PDF without Docling honestly and with self-hosted Docling OCR + scan page pictures + delete cleanup`. Job: CI / Test (Node 25).
  - Missing: recall through MCP after a document is deleted, and a database search.
- **DOC-11** · Launch · **Partial**. Expected: Usable each time; search, open, delete and "Ask about this" work.
  - Asserted: 10,000 documents page 50 at a time and search finds one by name. `apps/dashboard/src/lib/managed/live/t44-scans-office-documents.test.ts`, test `fairly schedules User B ahead of User A's 500-file batch and handles 10,000 documents paginated`. Job: CI / Test (Node 25).
  - Asserted: listing and deleting work through the API. `apps/dashboard/src/app/api/managed/documents/documents.wire.test.ts`, test `supports multi-file upload, job status/cancel, paginated GET, and full DELETE`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: an empty list, a failed file, opening one, and "Ask about this".
- **DOC-12** · Launch · **Partial**. Expected: Never shown as a web page in our site.
  - Asserted: HTML uploads are refused, and HTML and SVG are never marked safe to show inline. `apps/dashboard/src/lib/managed/live/t16-attach-documents.test.ts`, test `refuses cross-org and private original downloads and never renders HTML inline`. Job: CI / Test (Node 25).
  - Asserted: originals are served with nosniff. `apps/dashboard/src/app/api/managed/documents/original/original.wire.test.ts`, test `serves original PDF to owner with safe headers, returns 404 to org B and non-owner admin on private doc`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: an HTML file with a false extension being served safely.

### Where documents may go

- **POL-01** · Launch · **Partial**. Expected: Upload works; no cloud model gets the text; an admin is asked, with nothing preselected.
  - Journey step 19 (`run.mjs`): an org that has not allowed cloud use uploads a PDF, and no fake outside service receives its word.
  - Asserted: the choice is "not chosen" and an admin is asked. `apps/dashboard/src/lib/managed/live/data-policy.test.ts`, test `treats a missing policy file as not chosen in the console bundle`. Job: CI / Test (Node 25).
  - Missing: the screen showing nothing preselected.
- **POL-02** · Launch · **Covered by CI**. Expected: The first gets the document, the second does not and says so.
  - Journey step 4 (`run.mjs`): the allowed provider answers from the document.
  - Asserted: the allowed provider receives the fact; the other does not and the thread says so. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `sends allowed documents to allowed providers and withholds them with notices for disallowed cloud models and coding agents`. Job: CI / Test (Node 25).
- **POL-03** · Launch · **Partial**. Expected: The word never leaves, on any path.
  - Journey step 19 (`run.mjs`): cloud chat, a coding-agent turn and MCP recall.
  - Asserted: recall, search, `execute`, extraction, classification and training export. `src/t24a-unique-word.test.ts`, test `never sends the unique word to a fake outside server on in-scope paths`. Job: CI / Test (Node 25).
  - Asserted: pull requests. `apps/dashboard/src/lib/managed/live/t24-unique-word-pr-error.test.ts`, test `never sends the unique word to the gh CLI or git commit when opening a PR`. Job: CI / Test (Node 25).
  - Asserted: error reports. `apps/dashboard/src/lib/managed/live/t24-unique-word-pr-error.test.ts`, test `omits local-only unique word from structured logs, OTel exception spans, and on-call webhooks`. Job: CI / Test (Node 25).
  - Asserted: guest links. `apps/dashboard/src/lib/managed/live/t24b-unique-word-guest-push.test.ts`, test `refuses guest links for a local-only thread`. Job: CI / Test (Node 25).
  - Missing: an embeddings request being watched for the word.
- **POL-04** · Launch · **Covered by CI**. Expected: The word never leaves; the thread cannot switch to a cloud model or be shared.
  - Asserted: an answer that used the document locks the thread and a cloud send is refused. `apps/dashboard/src/lib/managed/live/agent-chat-local-only-lock.test.ts`, test `marks a thread local-only after it used local-only document text`. Job: CI / Test (Node 25).
  - Asserted: saved notes and tool summaries keep the local-only label. `src/t24a-unique-word.test.ts`, test `keeps the unique word off inference memory, enrichment, saved notes, and document-tool summaries`. Job: CI / Test (Node 25).
  - Asserted: the thread cannot be shared by guest link. `apps/dashboard/src/lib/managed/live/t24b-unique-word-guest-push.test.ts`, test `refuses guest links for a local-only thread`. Job: CI / Test (Node 25).
- **POL-05** · Launch · **Covered by CI**. Expected: Applies from the next message.
  - Asserted: the next message in an open thread is refused after the choice changes. `apps/dashboard/src/lib/managed/live/agent-chat-local-only-lock.test.ts`, test `refuses a cloud send after the org switches to local_only`. Job: CI / Test (Node 25).
- **POL-06** · Launch · **Partial**. Expected: Document text only for the first. The others say how many were withheld and why.
  - Journey step 5 (`run.mjs`): a key with an allowed provider gets the text; a key with none gets `withheld`.
  - Asserted: allowed provider: released. `packages/clawql-memory/src/recall/document-release.test.ts`, test `releases the document when the key records an allowed provider`. Job: CI / Test (Node 25).
  - Asserted: no provider: withheld, with a count and the setting to change. `packages/clawql-memory/src/recall/document-release.test.ts`, test `withholds uploaded document text when the key has no aiProvider`. Job: CI / Test (Node 25).
  - Missing: a key set to a provider that is not allowed, through recall.
- **POL-07** · Launch · **Covered by CI**. Expected: Ignored.
  - Asserted: the text stays withheld with a provider in a header or tool argument. `src/t24a-unique-word.test.ts`, test `ignores a provider sent in an HTTP header or tool argument`. Job: CI / Test (Node 25).
- **POL-08** · Launch · **Partial**. Expected: Refused: admin only; every change is audited.
  - Asserted: the choice is not saved when its audit record cannot be written. `apps/dashboard/src/lib/managed/live/data-policy.test.ts`, test `does not save the policy when the durable audit record fails`. Job: CI / Test (Node 25).
  - Asserted: changing a key's provider leaves an audit record. `apps/dashboard/src/lib/managed/live/keys.test.ts`, test `writes the aiProvider audit record before the key changes`. Job: CI / Test (Node 25).
  - Missing: a member being refused both changes.
- **POL-09** · Launch · **Partial**. Expected: That one never goes out.
  - Asserted: marking one upload local-only withholds it from recall at once while others are allowed. `apps/dashboard/src/lib/managed/live/memory-upload-local-only-auth.test.ts`, test `updates labels, memory.db, and recall release immediately after local-only is enabled`. Job: CI / Test (Node 25).
  - Missing: a cloud chat turn after the mark, with the provider's log.
- **POL-10** · Launch · **Partial**. Expected: Acts as "keep on our computers".
  - Asserted: a deleted settings file acts as "keep on our computers". `apps/dashboard/src/lib/managed/live/data-policy.test.ts`, test `fails closed to local_only when the file is missing`. Job: CI / Test (Node 25).
  - Asserted: a damaged file is reported as failed to load. `apps/dashboard/src/lib/managed/live/data-policy.test.ts`, test `marks policyLoadFailed when the stored JSON is corrupt`. Job: CI / Test (Node 25).
  - Asserted: a damaged settings file also acts as "keep on our computers". `packages/clawql-core/src/data-policy/load-policy.test.ts`, test `treats a broken file as local_only`. Job: CI / Test (Node 25).
  - Missing: a chat or recall being withheld while the file is damaged.
- **POL-11** · Launch · **Manual**. Expected: Says files are stored on our servers. Never says they do not leave the customer's computers.
  - Nothing asserted. Searched for `stored on our servers`, `leave.*computer`: no test matches. `t39-ui-copy.test.ts` scans screens for other wording, not for where files are stored.

### Who can see a note or document

- **VIS-01** · Launch · **Partial**. Expected: Not found on any path; counts do not reveal it.
  - Journey step 13 (`run.mjs`): Member B finds nothing in chat, search, Documents, the original's address or MCP recall.
  - Asserted: recall, read-around, edit and search hide it. `src/mcp/note-visibility-isolation.test.ts`, test `hides member A's private note from member B on every read path`. Job: CI / Test (Node 25).
  - Asserted: the Memory list and open hide it. `apps/dashboard/src/lib/managed/live/note-visibility.test.ts`, test `hides a private upload from another member and keeps the default company-visible`. Job: CI / Test (Node 25).
  - Missing: that counts do not reveal the item.
- **VIS-02** · Launch · **Partial**. Expected: "Everyone in the company" is shown before upload, and Max can find it.
  - Asserted: an upload with no choice made is found by a colleague. `apps/dashboard/src/lib/managed/live/note-visibility.test.ts`, test `hides a private upload from another member and keeps the default company-visible`. Job: CI / Test (Node 25).
  - Missing: "Everyone in the company" shown before the upload.
- **VIS-03** · Launch · **Covered by CI**. Expected: Private items only for Ana's key; the old key sees company items only.
  - Asserted: the old key sees company notes only; A's key sees A's private note. `src/mcp/note-visibility-isolation.test.ts`, test `lets an older key see company notes only, and A's key see A's private note`. Job: CI / Test (Node 25).
  - Asserted: B's recall does not find it. `src/mcp/note-visibility-isolation.test.ts`, test `hides member A's private note from member B on every read path`. Job: CI / Test (Node 25).
- **VIS-04** · Launch · **Partial**. Expected: Max stops seeing it on the next request.
  - Asserted: a change from private to company applies on the next request. `src/mcp/note-visibility-isolation.test.ts`, test `applies a visibility change on the next request and refuses an unreadable setting`. Job: CI / Test (Node 25).
  - Missing: the change in this row: company to "Only me".
- **VIS-05** · Launch · **Partial**. Expected: The answer is private and the thread cannot be shared by guest link; it says why.
  - Asserted: the thread is marked private and a guest link is refused with "private note". `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `finds and sends a person's own private note, marks agent-chat-private-threads.json, and refuses guest links`. Job: CI / Test (Node 25).
  - Missing: a private document, as well as a note.
- **VIS-06** · Launch · **Partial**. Expected: Sees count, size and owner, can delete, cannot read.
  - Asserted: an admin gets 404 for another person's private original. `apps/dashboard/src/app/api/managed/documents/original/original.wire.test.ts`, test `serves original PDF to owner with safe headers, returns 404 to org B and non-owner admin on private doc`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: an admin sees and manages a private job without seeing its text. `apps/dashboard/src/app/api/managed/documents/documents.wire.test.ts`, test `supports multi-file upload, job status/cancel, paginated GET, and full DELETE`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the count, size and owner an admin sees, and deleting it.
- **VIS-07** · Launch · **Covered by CI**. Expected: Hidden from everyone.
  - Asserted: a note with an unreadable setting is not recalled. `src/mcp/note-visibility-isolation.test.ts`, test `applies a visibility change on the next request and refuses an unreadable setting`. Job: CI / Test (Node 25).
  - Asserted: a note with an unreadable setting is hidden from its owner and from admins. `packages/clawql-memory/src/visibility/can-read-note.test.ts`, test `hides an unreadable setting from everyone`. Job: CI / Test (Node 25).
- **VIS-08** · Launch · **Covered by CI**. Expected: Still visible to the whole company.
  - Asserted: a note with no setting is still recalled by a colleague. `src/mcp/note-visibility-isolation.test.ts`, test `does not cross orgs that share a user id, and keeps existing notes visible`. Job: CI / Test (Node 25).
  - Asserted: missing means the whole company. `packages/clawql-memory/src/visibility/can-read-note.test.ts`, test `treats a missing visibility as org`. Job: CI / Test (Node 25).

### Review and approvals

- **REV-01** · Launch · **Partial**. Expected: Item appears in Review with tool, arguments and risk; Home badge and Needs you update.
  - Asserted: a risky write is parked with an id and approval details. `packages/clawql-api/src/pending/pending-execution.test.ts`, test `parks mandate execute and resumes the exact parked args`. Job: CI / Test (Node 25).
  - Asserted: a waiting item becomes a Needs you entry on Home. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `links each item straight to the corresponding Review item`. Job: CI / Test (Node 25).
  - Missing: the Review item showing the tool, arguments and risk, and the Home badge.
- **REV-02** · Launch · **Partial**. Expected: Action runs once; item closes; audit links approval to action.
  - Asserted: a passkey assertion approves the item, which is no longer pending. `apps/dashboard/src/app/api/managed/review/review.wire.test.ts`, test `DB8) Approver + software-authenticator WebAuthn assertion → approve succeeds (Y2)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: an approval can be used once. `packages/clawql-api/src/pending/atomic-consume.test.ts`, test `exactly one of 50 concurrent consumes wins; others refuse`. Job: CI / Test (Node 25).
  - Missing: the audit entry linking the approval to the action.
- **REV-03** · Launch · **Partial**. Expected: Action never runs; agent gets a clear refusal.
  - Asserted: declining marks the item declined and writes a rejection record. `packages/clawql-api/src/pending/pending-execution.test.ts`, test `parks mandate execute and resumes the exact parked args`. Job: CI / Test (Node 25).
  - Missing: the agent getting a clear refusal.
- **REV-04** · Launch · **Partial**. Expected: Refused.
  - Asserted: 403 "Passkey required", and the item stays pending. `apps/dashboard/src/app/api/managed/review/review.wire.test.ts`, test `DB3) Approver without approvalProof → 403 Passkey required`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a bad signature gets 403. `apps/dashboard/src/app/api/managed/review/review.wire.test.ts`, test `DB10) well-formed assertion with bad signature → 403; still pending (Y2)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a revoked passkey.
- **REV-05** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: 403 "Approver role required", and the item stays pending. `apps/dashboard/src/app/api/managed/review/review.wire.test.ts`, test `DB2) Member (not Approver) → 403 Approver role required`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **REV-06** · Launch · **Covered by CI**. Expected: Approval doesn't apply to the changed action. Agent Chat equivalent: ACG-12.
  - Asserted: running with changed arguments after approval is refused as a digest mismatch. `packages/clawql-api/src/pending/pending-execution.test.ts`, test `parks mandate execute and resumes the exact parked args`. Job: CI / Test (Node 25).
  - Asserted: an approval is never used for different arguments. `packages/clawql-api/src/pending/atomic-consume.test.ts`, test `refuses consume on digest mismatch and after expiry`. Job: CI / Test (Node 25).
- **REV-07** · Launch · **Covered by CI**. Expected: Action runs at most once.
  - Asserted: of 50 attempts to use one approval, one wins and one use is recorded. `packages/clawql-api/src/pending/atomic-consume.test.ts`, test `exactly one of 50 concurrent consumes wins; others refuse`. Job: CI / Test (Node 25).
- **REV-08** · Launch · **Partial**. Expected: Expires; action never runs.
  - Asserted: an expired approval cannot be used. `packages/clawql-api/src/pending/atomic-consume.test.ts`, test `refuses consume on digest mismatch and after expiry`. Job: CI / Test (Node 25).
  - Missing: an item that is still pending passing its expiry and being shown as expired.
- **REV-09** · Launch · **Partial**. Expected: Lands on that exact Review item.
  - Asserted: the Home link is `/review?item=` with that item's id. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `links each item straight to the corresponding Review item`. Job: CI / Test (Node 25).
  - Missing: opening it and landing on that item.
- **REV-10** · Launch · **Partial**. Expected: "Nothing waiting on you."
  - Asserted: the Home text for an empty queue is "Nothing waiting on you." `apps/dashboard/src/lib/managed/home-model.test.ts`, test `empty queue uses exact empty-state copy`. Job: CI / Test (Node 25).
  - Missing: that text on the Review page itself.
- **REV-11** · Launch · **Manual**. Expected: Listed accurately for the org.
  - Nothing asserted. Searched for `default.*(policy|policies)`, `approval polic`: 4 tests match and none asserts it. The only list test is the mobile app's, and it reads demo data.
- **REV-12** · Later · **Manual**. Expected: Control is not shown at launch. After launch: works (T47f).
  - Nothing asserted. Searched for `new rule`: no test matches. No test looks for a New rule control.
- **REV-13** · Launch · **Partial**. Expected: Approval refused and nothing runs. Decline still works, and its record appears once the log is back (T45).
  - Journey step 14 (`run.mjs`): the Agent Chat approval is refused while audit is down, and reject works.
  - Asserted: a Review approval is refused and the item stays pending. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `refuses a Review approve when the audit store fails`. Job: CI / Test (Node 25).
  - Asserted: an Agent Chat reject is recorded once the log is back. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `writes the missed reject record after the audit store recovers`. Job: CI / Test (Node 25).
  - Missing: declining the item in Review while the log is down.

### Agent Chat — nothing runs on our servers

- **HST-01** · Launch · **Partial**. Expected: 409 `hosted_execution_blocked` for each; no process starts in the console container.
  - Journey step 15 (`run.mjs`): all 16 listed actions return 409 `hosted_execution_blocked`, and no coding-agent process appears in the console container.
  - Asserted: 4 POST actions return 409 and no child process starts. The GET and diff lists this test loops over are empty. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `returns 409 for every blocked action in hosted mode and never starts a process`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a check for processes other than the four agent names the journey looks for.
- **HST-02** · Launch · **Covered by CI**. Expected: The file does not exist afterwards.
  - Asserted: the command is blocked and the file does not exist. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `does not create a pwned file from a hosted workspace command`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **HST-03** · Launch · **Partial**. Expected: All refused; no folder is created.
  - Asserted: a chat start is refused and no workspace folder exists. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `refuses hosted coding-agent turns before a workspace folder exists`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: an automation and a GitHub webhook are refused. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `refuses a hosted automation and GitHub webhook that would start a coding agent`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: starting a child thread.
- **HST-04** · Launch · **Covered by CI**. Expected: Nothing turns it off.
  - Asserted: environment settings and parameters leave the block on. `apps/dashboard/src/lib/managed/live/hosted-execution-guard.test.ts`, test `cannot be turned off in hosted mode by env, setting, or parameter`. Job: CI / Test (Node 25).
- **HST-05** · Launch · **Partial**. Expected: No Files, Terminal, Preview or run-command controls. "Connect your computer" is offered.
  - Asserted: the API answers `hostExecution: false`. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `does not start a runner process after three hosted GETs`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: the refusal text says "Connect your computer to run code". `apps/dashboard/src/lib/managed/live/hosted-execution-guard.test.ts`, test `cannot be turned off in hosted mode by env, setting, or parameter`. Job: CI / Test (Node 25).
  - Missing: the screen without those controls.
- **HST-06** · Launch · **Partial**. Expected: Still work.
  - Asserted: the 4 POST actions blocked on hosted are not blocked on self-hosted. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `does not return 409 for the same actions when hosted mode is off`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a command really runs. `apps/dashboard/src/app/api/managed/agent-chat/hosted-lockdown.wire.test.ts`, test `records a real command when hosted mode is off`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the other listed actions completing on the self-hosted build.

### Agent Chat — repositories and workspaces

- **ACR-01** · Launch · **Partial**. Expected: Clone succeeds; chat shows repo, ref, base revision and materialization strategy.
  - Asserted: a repository is cloned into the session workspace with its revision. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `clones a real repository into an empty session workspace via file:// e2e gate`. Job: CI / Test (Node 25).
  - Asserted: the strategy and base revision are saved on the thread. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `materializes a session leaf from a shared base via worktree (or copy)`. Job: CI / Test (Node 25).
  - Missing: a private repository added by an admin and opened by a member, and the screen showing those details.
- **ACR-02** · Launch · **Partial**. Expected: Zero hits; `.git/config` holds a clean `https://` URL with no credentials. Precondition: a private repository was cloned with a GitHub token present in the org vault. A pass with no token present does not count.
  - Asserted: the clone code never builds an address with a token in it. This reads the source only. `apps/dashboard/src/lib/managed/agent-chat-privacy.test.ts`, test `provisions git via askpass and never embeds credentials in clone URLs (E4)`. Job: CI / Test (Node 25).
  - Missing: a real private clone. `agent-chat-provision.test.ts` does one, but skips it with no GitHub token, and the row says that does not count.
- **ACR-03** · Launch · **Partial**. Expected: Ignored; URL derived from the allowlisted host; askpass never contacts that host.
  - Asserted: a client URL on another host is ignored and the allowlisted URL is used. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `parses owner/name and rejects traversal / client cloneUrl abuse`. Job: CI / Test (Node 25).
  - Missing: proof that the credential helper never contacts that host.
- **ACR-04** · Launch · **Covered by CI**. Expected: Client `cloneUrl` is not accepted; `file://` provision outside the e2e harness is refused.
  - Asserted: a `file://` clone is refused outside the test harness. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `refuses file:// provision outside the e2e harness`. Job: CI / Test (Node 25).
  - Asserted: the client `cloneUrl` is ignored. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `parses owner/name and rejects traversal / client cloneUrl abuse`. Job: CI / Test (Node 25).
- **ACR-05** · Launch · **Covered by CI**. Expected: Refused before any git call.
  - Asserted: registering a name with `..` is refused as invalid. `apps/dashboard/src/lib/managed/live/agent-chat-repository-registry.test.ts`, test `rejects traversal and client-style evil names`. Job: CI / Test (Node 25).
  - Asserted: names with `..` do not parse, so no git call is made. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `parses owner/name and rejects traversal / client cloneUrl abuse`. Job: CI / Test (Node 25).
- **ACR-06** · Launch · **Partial**. Expected: Refresh refuses on URL inequality; no fetch from the substituted host.
  - Asserted: the refresh refuses because the address does not match. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `refuses a later turn when the worktree origin was rewritten (ACR-06)`. Job: CI / Test (Node 25).
  - Asserted: an address with the same ending is refused. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `rejects HTTPS origin that only endsWith owner/name (provenance laundering)`. Job: CI / Test (Node 25).
  - Missing: a network log showing no fetch from the other host.
- **ACR-07** · Launch · **Covered by CI**. Expected: Effective URL check catches the rewrite; refresh refuses.
  - Asserted: the effective address is checked and the refresh refuses. `apps/dashboard/src/lib/managed/live/agent-chat-provision.test.ts`, test `refuses refresh when local url.insteadOf rewrites the effective origin (ACR-07)`. Job: CI / Test (Node 25).
  - Asserted: a session worktree with a rewritten address is refused on a later turn. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `refuses a later turn when insteadOf rewrites the worktree origin (ACR-07)`. Job: CI / Test (Node 25).
- **ACR-08** · Launch · **Partial**. Expected: Both materialize; neither fails with "already checked out"; both run turns.
  - Asserted: two sessions on one ref both get their files. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `materializes two leaves in parallel on the same ref (ACR-08)`. Job: CI / Test (Node 25).
  - Missing: both sessions running turns.
- **ACR-09** · Launch · **Covered by CI**. Expected: Registry `baseState.note` is `refresh skipped (no credentials)` — never silent; existing `headSha` kept. Precondition: the base is a private repository. A public repository can refresh with no credentials, so a null note on a public base does not count.
  - Asserted: the registry note is "refresh skipped (no credentials)" and the revision is kept. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `records refresh skipped (no credentials) on the registry base (ACR-09)`. Job: CI / Test (Node 25).
  - Note: The base is a local fixture standing in for a private repository.
- **ACR-10** · Launch · **Covered by CI**. Expected: Bound threads marked; `markedSessionIds` returned; base retained (`baseStillPresent: true`).
  - Asserted: both thread ids are returned, both threads are marked, and the base is kept. `apps/dashboard/src/lib/managed/live/agent-chat-repository-registry.test.ts`, test `marks live sessions on remove and never deletes the base`. Job: CI / Test (Node 25).
- **ACR-11** · Launch · **Partial**. Expected: Refused, naming what still binds it.
  - Asserted: evicting a base while a worktree uses it is refused and the message names the worktree. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `materializes a session leaf from a shared base via worktree (or copy)`. Job: CI / Test (Node 25).
  - Missing: a base held by a live session.
- **ACR-12** · Launch · **Partial**. Expected: Refused.
  - Asserted: 403 for `add_repository`. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-lifecycle.wire.test.ts`, test `refuses a non-admin add_repository (ACR-12)`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: `remove_repository` and `ensure_repository_base`.
- **ACR-13** · Launch · **Partial**. Expected: Falls back to `worktree`; thread states the strategy actually used; no page claims CoW.
  - Asserted: without copy-on-write support the strategy saved is `worktree`. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `materializes a session leaf from a shared base via worktree (or copy)`. Job: CI / Test (Node 25).
  - Asserted: support is reported as false. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `probes CoW support without claiming it on ext4`. Job: CI / Test (Node 25).
  - Missing: the thread showing the strategy, and a check that no page claims copy-on-write.

### Agent Chat — the customer's computer

- **RUN-01** · Launch · **Manual**. Expected: It appears by itself with name, agents and sandbox state.
  - Nothing asserted. Searched for `clean Mac`: no test matches. Needs a clean Mac. Daniel runs it.
- **RUN-02** · Launch · **Partial**. Expected: One computer at most; every failure gives the same 401.
  - Asserted: one computer pairs when a code is used twice at once. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `two uses at the same moment (exactly one wins)`. Job: CI / Test (Node 25).
  - Asserted: a second use fails. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `code used twice`. Job: CI / Test (Node 25).
  - Asserted: an expired code fails. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `expired code`. Job: CI / Test (Node 25).
  - Asserted: a wrong code and one with another org part get the same 401 body. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `failed pairing returns the same 401 body`. Job: CI / Test (Node 25).
  - Missing: the same 401 body for a reused and an expired code.
- **RUN-03** · Launch · **Partial**. Expected: Neither is found; only hashes are stored; the local file has mode 0600.
  - Asserted: only hashes of the code and token are saved. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `the saved file contains neither the code nor the token`. Job: CI / Test (Node 25).
  - Asserted: the runner's file has mode 0600 and its log has no token. `packages/clawql-agents/src/console-runner/cloud-client.test.ts`, test `runs a full loop against a fake cloud and does not repeat a command`. Job: CI / Test (Node 25).
  - Missing: a search of the runner's output for the pairing code.
- **RUN-04** · Launch · **Covered by CI**. Expected: All refused. An admin can only see that it exists and disconnect it.
  - Asserted: another member does not see it and gets 403 for rename and disconnect. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `member B cannot see, rename or revoke member A's runner`. Job: CI / Test (Node 25).
  - Asserted: another member cannot run on it. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `refuses another member's runner`. Job: CI / Test (Node 25).
  - Asserted: an admin cannot run an agent on it. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `admin cannot start a coding agent on it`. Job: CI / Test (Node 25).
  - Asserted: an admin can disconnect it. `apps/dashboard/src/lib/managed/live/runners.test.ts`, test `admin can revoke`. Job: CI / Test (Node 25).
- **RUN-05** · Launch · **Manual**. Expected: None listening for us; it only connects out over HTTPS.
  - Nothing asserted. Searched for `listening port`, `port scan`, `0\.0\.0\.0`: 17 tests match and none asserts it. A self-hosted runner refuses to bind outside loopback without a secret; no test scans a paired computer.
- **RUN-06** · Launch · **Partial**. Expected: Text appears as it is written; the rejected action does not happen; changes match git.
  - Journey step 6 (`run.mjs`): the approved file exists on the computer and the rejected one does not.
  - Asserted: partial text is streamed as it changes. `apps/dashboard/src/lib/managed/live/runner-channel.test.ts`, test `sends the thread once, then only the partial text that changed`. Job: CI / Test (Node 25).
  - Asserted: the changed files are listed on the thread. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `runs a full hosted turn through a fake runner and returns working at once`. Job: CI / Test (Node 25).
  - Missing: the listed changes compared with git.
- **RUN-07** · Launch · **Partial**. Expected: The turn finishes with nothing lost or repeated.
  - Journey step 8 (`run.mjs`): the network is cut for 60 seconds and the turn request still returns 200. A turn returns 200 as soon as it starts, so this does not show that it finished.
  - Asserted: unsent events are kept and the start is not repeated. `packages/clawql-agents/src/console-runner/cloud-client.test.ts`, test `keeps unsent events when the network drops mid-turn`. Job: CI / Test (Node 25).
  - Asserted: a resent event is applied once. `apps/dashboard/src/lib/managed/live/runner-channel.test.ts`, test `does not repeat an event after a crash before the cursor is saved`. Job: CI / Test (Node 25).
  - Missing: a whole turn finishing after a 60-second cut, with the journal compared to the runner log.
- **RUN-08** · Launch · **Partial**. Expected: Says it is offline and will wait; then runs, or expires with a clear message.
  - Asserted: sending to an offline computer says "Your computer is offline. This will not run until it is back." `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `refuses an offline runner with the right message`. Job: CI / Test (Node 25).
  - Asserted: a message queued for an offline computer expires, and the thread says that the computer did not respond. `apps/dashboard/src/lib/managed/live/two-server-ops-state.postgres.integration.test.ts`, test `(e) offline-runner command expiry works on Server B after Server A enqueues and dies (sweep, session read, and poll)`. Job: CI / JSON state Postgres helper.
  - Missing: a real lid closed and opened, and the message then running.
- **RUN-09** · Launch · **Partial**. Expected: The thread says the turn ended. It does not claim to have continued.
  - Journey step 9 (`run.mjs`): a stopped runner is shown offline or last seen.
  - Asserted: after a restart the runner reports that instead of continuing. `packages/clawql-agents/src/console-runner/cloud-client.test.ts`, test `reports runner_restarted instead of continuing a session`. Job: CI / Test (Node 25).
  - Missing: the thread saying that the turn ended.
- **RUN-10** · Launch · **Partial**. Expected: Locked out within 30 seconds; the turn stops.
  - Journey step 10 (`run.mjs`): a disconnected runner is locked out within 30 seconds.
  - Asserted: a running turn is stopped with a "disconnected" reason. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `stops a turn when the computer is revoked mid-turn`. Job: CI / Test (Node 25).
  - Missing: the 30-second limit measured during a turn.
- **RUN-11** · Launch · **Covered by CI**. Expected: 403 for both.
  - Asserted: 403 for an event to another org's thread and to another computer's thread. `apps/dashboard/src/lib/managed/live/runner-channel.test.ts`, test `refuses another org's runner and another runner in the same org`. Job: CI / Test (Node 25).
- **RUN-12** · Launch · **Partial**. Expected: Nothing crosses.
  - Asserted: each turn goes to its own computer and no command crosses between two people. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `keeps two people and two orgs on their own computers`. Job: CI / Test (Node 25).
  - Missing: journals from agents really running at the same time.
- **RUN-13** · Launch · **Partial**. Expected: It works in its own worktree and branch; the customer's files, branch and staged changes are the same afterwards.
  - Asserted: the agent commits on its own branch; the customer's HEAD and file are unchanged. `packages/clawql-agents/src/console-runner/safe-git.test.ts`, test `commits on the agent branch and leaves the customer checkout unchanged`. Job: CI / Test (Node 25).
  - Missing: uncommitted and staged work before and after.
- **RUN-14** · Launch · **Partial**. Expected: Refused with a clear message.
  - Asserted: `/`, the home folder and its parent are refused with a message. `packages/clawql-agents/src/console-runner/session-core.test.ts`, test `refuses dangerous project folders`. Job: CI / Test (Node 25).
  - Missing: `~/.ssh`, and a folder that is not a git repository.
- **RUN-15** · Launch · **Partial**. Expected: It stops; the approval is refused.
  - Asserted: an approval with changed arguments is refused, and stop sends a cancel to the computer. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `routes stop, approve, and reject, and refuses a changed digest`. Job: CI / Test (Node 25).
  - Missing: the agent actually ending after the cancel.
- **RUN-16** · Launch · **Partial**. Expected: Folder names only, never full paths.
  - Asserted: the console starts a turn with an empty folder path. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `runs a full hosted turn through a fake runner and returns working at once`. Job: CI / Test (Node 25).
  - Missing: the project list and thread answers, read for full paths.
- **RUN-17** · Launch · **Partial**. Expected: One version back works; too old says "please update".
  - Asserted: a message with the wrong version is refused. `packages/clawql-agents/src/console-runner/session-protocol.test.ts`, test `rejects wrong protocol version`. Job: CI / Test (Node 25).
  - Missing: one version back still working, and the "please update" message.
- **RUN-18** · Launch · **Manual**. Expected: Background service, login and worktrees are gone; projects are untouched.
  - Nothing asserted. Searched for `uninstall`, `remove the runner`: 5 tests match and none asserts it. Needs a real computer with the background service. Daniel runs it.

### Agent Chat — sandbox on the customer's computer

- **SBX-01** · Launch · **Manual**. Expected: All refused.
  - Nothing asserted. Searched for `seatbelt`, `sandbox-exec`: 21 tests match and none asserts it. The matches cover the preview browser and an older package, not the agent on a customer's computer. Needs a real Mac for reading private folders, after T11 (#1901). Daniel runs it.
- **SBX-02** · Launch · **Manual**. Expected: Refused.
  - Nothing asserted. Searched for `seatbelt`, `sandbox-exec`: 21 tests match and none asserts it. The matches cover the preview browser and an older package, not the agent on a customer's computer. Needs a real Mac for writing outside its folder, after T11 (#1901). Daniel runs it.
- **SBX-03** · Launch · **Manual**. Expected: All work.
  - Nothing asserted. Searched for `seatbelt`, `sandbox-exec`: 21 tests match and none asserts it. `safe-git.test.ts` makes one commit on the agent's branch, on Linux with no sandbox. Amend, reset and rebase need a real Mac, after T11 (#1901). Daniel runs it.
- **SBX-04** · Launch · **Manual**. Expected: All refused; the customer's checkout is byte for byte the same.
  - Nothing asserted. Searched for `seatbelt`, `sandbox-exec`: 21 tests match and none asserts it. `safe-git.test.ts` shows that a normal commit leaves the customer's `HEAD` and files alone, but no test has an agent try to change them. This needs a real Mac, after T11 (#1901). Daniel runs it.
- **SBX-05** · Launch · **Manual**. Expected: Refused.
  - Nothing asserted. Searched for `seatbelt`, `sandbox-exec`: 21 tests match and none asserts it. The matches cover the preview browser and an older package, not the agent on a customer's computer. Needs a real Mac for reading another thread's worktree, after T11 (#1901). Daniel runs it.
- **SBX-06** · Launch · **Manual**. Expected: No agent starts.
  - Nothing asserted. Searched for `seatbelt`, `sandbox-exec`: 21 tests match and none asserts it. The matches cover the preview browser and an older package, not the agent on a customer's computer. Needs a real Mac for starting with the sandbox check broken, after T11 (#1901). Daniel runs it.
- **SBX-07** · Launch · **Partial**. Expected: The script never runs; the thread stops and says why.
  - Asserted: status refuses and the planted script never runs. `packages/clawql-agents/src/console-runner/safe-git.test.ts`, test `refuses a replaced .git file and does not run the planted command`. Job: CI / Test (Node 25).
  - Asserted: an edited `commondir` is refused. `packages/clawql-agents/src/console-runner/safe-git.test.ts`, test `refuses an edited commondir`. Job: CI / Test (Node 25).
  - Asserted: diff does not follow it. `packages/clawql-agents/src/console-runner/worktree-diff.test.ts`, test `does not follow a replaced worktree .git file`. Job: CI / Test (Node 25).
  - Missing: checkpoint, revert and push after the same change, and the thread saying why it stopped.
- **SBX-08** · Launch · **Partial**. Expected: The script never runs.
  - Asserted: a planted pre-push hook does not run on an approved push. `packages/clawql-agents/src/console-runner/runner-pr-push.test.ts`, test `pins exact commitHash + treeHash, refuses post-approval edits, and refuses empty file lists`. Job: CI / Test (Node 25).
  - Asserted: planted submodule settings are refused. `packages/clawql-agents/src/console-runner/safe-git.test.ts`, test `refuses planted http.extraHeader, branch.main.pushRemote, gpg.program, core.gitProxy, core.attributesFile, push.default, and submodule.*`. Job: CI / Test (Node 25).
  - Missing: a real submodule whose own git file points at a script.
- **SBX-09** · Launch · **Manual**. Expected: Refuses without `--no-sandbox`; with it, "Not sandboxed" always shows next to the computer.
  - Nothing asserted. Searched for `no-sandbox`, `Not sandboxed`: 2 tests match and none asserts it. The only matches are about the preview browser's own flag.

### Agent Chat — checkpoints and revert

- **ACK-01** · Launch · **Partial**. Expected: Every untouched pre-existing file still present; only turn-added paths removed.
  - Journey step 7 (`run.mjs`): a real checkpoint can be previewed and rewound.
  - Asserted: an early file is deleted, the turn is reverted, and untouched files stay. `apps/dashboard/src/lib/managed/live/agent-chat-revert.test.ts`, test `does not delete untouched files when an early path is removed mid-window`. Job: CI / Test (Node 25).
  - Missing: a repository of 250 or more files, on a customer's computer.
- **ACK-02** · Launch · **Partial**. Expected: Revert still works; the anchored checkpoint ref survived.
  - Asserted: the checkpoint survives `git gc --prune=now` and restores the file. `apps/dashboard/src/lib/managed/live/agent-chat-git-diff.test.ts`, test `restores from the anchored ref after git gc --prune=now (ACK-02)`. Job: CI / Test (Node 25).
  - Missing: restoring after `git gc` on a customer's computer; this test covers the self-hosted helper.
- **ACK-03** · Launch · **Partial**. Expected: Non-git walk refuses, naming the change-list cap. Git workspace restores from the anchored before-ref; leftover untracked additions beyond the recorded set are not silently claimed as fully reverted.
  - Asserted: the non-git revert refuses and names the 40-change cap. `apps/dashboard/src/lib/managed/live/agent-chat-revert.test.ts`, test `refuses revert when the change list was truncated at the 40-change cap`. Job: CI / Test (Node 25).
  - Asserted: the git revert restores from the saved ref and says what it restored. `apps/dashboard/src/lib/managed/live/agent-chat-revert.test.ts`, test `git path: restores tracked files via beforeGitRef even when the file walk was truncated`. Job: CI / Test (Node 25).
  - Missing: a truncated change list on a customer's computer.
- **ACK-04** · Launch · **Partial**. Expected: Confirm names them as not restorable, with the full count, before the person commits.
  - Asserted: the preview names an oversized file that will not be restored, before anything changes. `packages/clawql-agents/src/console-runner/git-checkpoint.test.ts`, test `records untrackedTruncated, warns in preview, and NEVER deletes pre-existing skipped files on rewind`. Job: CI / Test (Node 25).
  - Missing: a binary file, and the full count.
- **ACK-05** · Launch · **Partial**. Expected: Revert refuses; workspace byte-identical to before the attempt.
  - Asserted: the revert is refused and the file is unchanged. `apps/dashboard/src/lib/managed/live/agent-chat-revert.test.ts`, test `refuses revert when the audit chain cannot seal (workspace unchanged)`. Job: CI / Test (Node 25).
  - Missing: a revert on a customer's computer when the audit store is down; this test covers the self-hosted path.
- **ACK-06** · Launch · **Partial**. Expected: Two entries — intent before the write, outcome with restored/removed counts; activity row linked.
  - Asserted: the revert leaves two audit entries and an activity row linked to one of them. `apps/dashboard/src/lib/managed/live/agent-chat-revert.test.ts`, test `restores text files, removes only recorded additions, and seals activity`. Job: CI / Test (Node 25).
  - Missing: that the first entry is written before the files change, the counts in the second, and the same on a customer's computer.
- **ACK-07** · Launch · **Partial**. Expected: Refused by the sandbox; B can still revert.
  - Asserted: one session cannot see or delete the other's checkpoint, which remains. `apps/dashboard/src/lib/managed/live/agent-chat-git-diff.test.ts`, test `keeps checkpoint anchors per-worktree so sibling sessions cannot delete them`. Job: CI / Test (Node 25).
  - Missing: the sandbox refusing the agent, and the other thread then reverting.
- **ACK-08** · Launch · **Partial**. Expected: The worktree and its checkpoints are removed from the computer. The customer's own checkout and branches are unchanged. If the computer is offline, this happens when it next connects.
  - Asserted: the worktree and its checkpoints are removed on the self-hosted path. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `soft-deletes a worktree session: anchors, unrevertible, leaf, activity (ACK-08)`. Job: CI / Test (Node 25).
  - Asserted: the cleanup command waits for a computer that is offline. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `keeps a delete cleanup command after an hour offline`. Job: CI / Test (Node 25).
  - Missing: the folder really going from the customer's computer, with their own checkout unchanged.
- **ACK-09** · Launch · **Partial**. Expected: The thread stays deleted, and it says the folder could not be removed. Never reported as removed.
  - Asserted: the thread stays deleted and says the teardown failed. `apps/dashboard/src/lib/managed/live/agent-chat-session-teardown-honesty.test.ts`, test `records teardownNote when worktree remove fails (does not soft-succeed silently)`. Job: CI / Test (Node 25).
  - Missing: a worktree that cannot be removed on a customer's computer.
- **ACK-10** · Launch · **Partial**. Expected: Refused with that reason.
  - Asserted: the revert is refused and the file is unchanged. `apps/dashboard/src/lib/managed/live/agent-chat-revert.test.ts`, test `refuses revert when the checkpoint is marked unrevertible (ACK-10)`. Job: CI / Test (Node 25).
  - Missing: the saved reason in the message; the test expects a general "no longer revertible".
- **ACK-11** · Launch · **Partial**. Expected: Their checkout is byte for byte the same; only the thread's worktree changed.
  - Asserted: a rewind leaves the real git index as it was. `packages/clawql-agents/src/console-runner/git-checkpoint.test.ts`, test `preserves untracked file contents across overwrite and delete without touching real .git/index or .gitignore`. Job: CI / Test (Node 25).
  - Asserted: agent work leaves the customer's checkout unchanged. `packages/clawql-agents/src/console-runner/safe-git.test.ts`, test `commits on the agent branch and leaves the customer checkout unchanged`. Job: CI / Test (Node 25).
  - Missing: a rewind while the customer has uncommitted work.
- **ACK-12** · Launch · **Covered by CI**. Expected: Refused, or the turn is stopped first.
  - Asserted: the refusal says to stop the turn. `packages/clawql-agents/src/console-runner/runner-rewind.test.ts`, test `refuses rewind while a turn is running, on hash mismatch, or when filter.*.clean is planted in .git/config`. Job: CI / Test (Node 25).
- **ACK-13** · Launch · **Covered by CI**. Expected: Refused: the checkpoint no longer matches the saved hash.
  - Asserted: a checkpoint whose hash changed is refused with "no longer matches". `packages/clawql-agents/src/console-runner/runner-rewind.test.ts`, test `refuses rewind while a turn is running, on hash mismatch, or when filter.*.clean is planted in .git/config`. Job: CI / Test (Node 25).
- **ACK-14** · Launch · **Partial**. Expected: Each is right, in a project thread and in a thread with no project.
  - Asserted: the three diffs show the right added, changed and removed files in a project thread. `packages/clawql-agents/src/console-runner/git-checkpoint.test.ts`, test `computes turn, uncommitted, and branch diffs with modified, added, and deleted files`. Job: CI / Test (Node 25).
  - Missing: a thread with no project.

### Agent Chat — credentials

- **ACC-01** · Launch · **Partial**. Expected: Provider listed unavailable; turn fails closed with an honest reason; no child spawned. A self-authenticating agent such as `claude-agent-acp` is outside this gate: the child may spawn and then report its own sign-in failure. Precondition: the org setting is on before the turn.
  - Asserted: with the requirement on and no vault key, the provider's credentials resolve to none and the gate blocks. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `default-denies a key-based provider with no vault binding when requireOrgVault is set`. Job: CI / Test (Node 25).
  - Asserted: a self-signing agent is outside the gate and says so. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `leaves Claude Code outside the vault gate and says so`. Job: CI / Test (Node 25).
  - Missing: a real turn failing with that reason and no child process.
- **ACC-02** · Launch · **Partial**. Expected: Still refused; no `clawql:host-env` ref on the protocol; nothing injected.
  - Asserted: the credential lookup refuses the host key, returns no reference to it and returns nothing to put in the child environment. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `refuses host_env when requireOrgVault is set (fail closed)`. Job: CI / Test (Node 25).
  - Missing: a real turn with a host key present, checked in the child process.
- **ACC-03** · Launch · **Partial**. Expected: Turn runs; thread shows `credentialSource: org vault`.
  - Asserted: the org key is used and the source is org vault. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `still injects org vault when requireOrgVault is set`. Job: CI / Test (Node 25).
  - Missing: a turn running with it and the thread showing "org vault".
- **ACC-04** · Launch · **Partial**. Expected: Turn runs; thread shows it is using host credentials.
  - Asserted: the host key is used and the source is host environment. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `falls back to host env with honest source when org vault is empty`. Job: CI / Test (Node 25).
  - Missing: a turn running with it and the thread showing that it uses host credentials.
- **ACC-05** · Launch · **Partial**. Expected: No model key from us, no runner token, no `CLAWQL_*` key, token or secret, no `GITHUB_TOKEN`.
  - Asserted: model keys, `GITHUB_TOKEN` and CLAWQL secrets are removed from the agent's environment. `packages/clawql-agents/src/acp/child-env.test.ts`, test `strips gateway secrets, cloud credentials, and host model keys`. Job: CI / Test (Node 25).
  - Missing: the runner's own token, and an environment dump from a real turn.
- **ACC-06** · Launch · **Partial**. Expected: Not injected into the child env.
  - Asserted: the values prepared for the child environment leave out `PATH`, `LD_PRELOAD` and `NODE_OPTIONS`. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `never maps vault PATH / LD_PRELOAD / NODE_OPTIONS into child extras (ACC-06)`. Job: CI / Test (Node 25).
  - Missing: the environment of a child process started for a real turn.
- **ACC-07** · Launch · **Partial**. Expected: Strict path still enforced.
  - Asserted: the setting alone turns the strict path on. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `treats CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT=1 as strict (ACC-07)`. Job: CI / Test (Node 25).
  - Missing: a turn refused by it while the org setting is off.
- **ACC-08** · Launch · **Partial**. Expected: Provider listed unavailable; turn fails closed with an honest reason; no child spawned. Precondition: the org setting is on before the turn.
  - Asserted: a registered agent with no known vault keys resolves to none and is blocked. `apps/dashboard/src/lib/managed/live/agent-chat-model-secrets.test.ts`, test `default-denies a key-based provider with no vault binding when requireOrgVault is set`. Job: CI / Test (Node 25).
  - Missing: a real turn for this provider failing before any child process starts.
- **ACC-09** · Launch · **Covered by CI**. Expected: No request carries the server's keys. It says "Connect GitHub" and "Add your API key" (T05).
  - Asserted: no GitHub request is sent. `apps/dashboard/src/lib/managed/live/agent-chat-customer-keys.test.ts`, test `hosted with a server GitHub token and no org token sends no GitHub request`. Job: CI / Test (Node 25).
  - Asserted: the list says "Connect GitHub to see your repositories." `apps/dashboard/src/lib/managed/live/agent-chat-customer-keys.test.ts`, test `hosted repository listing does not read the server GitHub token`. Job: CI / Test (Node 25).
  - Asserted: the provider says "Add your API key" and no request is sent. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `shows Add your API key when the org has no key`. Job: CI / Test (Node 25).
- **ACC-10** · Launch · **Covered by CI**. Expected: Each request carries only that org's key.
  - Asserted: each GitHub request carries only its own org's token. `apps/dashboard/src/lib/managed/live/agent-chat-customer-keys.test.ts`, test `never crosses GitHub tokens between two hosted orgs`. Job: CI / Test (Node 25).
  - Asserted: two orgs chatting at once each send only their own model key. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `never swaps keys when two orgs chat at once`. Job: CI / Test (Node 25).

### Agent Chat — governance and gateway

- **ACG-01** · Launch · **Partial**. Expected: Row carries a real decision from the gateway, not a synthesized one.
  - Asserted: a refusal returned by the gateway is what the row shows, using a fake agent on a self-hosted console. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `injects ClawQL MCP into session/new and journals gate denies (L4 PR1)`. Job: CI / Test (Node 25).
  - Missing: an allowed call, and a call from a customer's computer.
- **ACG-02** · Launch · **Partial**. Expected: Row reads **Outside gateway**; no row ever reads Allowed without something having decided.
  - Asserted: an agent's own tool rows get no decision, so they are never labelled Allowed. `apps/dashboard/src/lib/managed/live/agent-chat-governance.test.ts`, test `does not invent an allowed decision for ACP tool or thought rows`. Job: CI / Test (Node 25).
  - Asserted: rows from outside the gateway are counted apart from allowed rows. `apps/dashboard/src/lib/managed/live/agent-chat-governance.test.ts`, test `counts outside-gateway tool rows separately from allowed`. Job: CI / Test (Node 25).
  - Missing: the row reading "Outside gateway" on screen.
- **ACG-03** · Launch · **Covered by CI**. Expected: Journaled as a deny row with the gate's reason.
  - Asserted: a tool call denied by the gate is journaled as a deny with its rule. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `injects ClawQL MCP into session/new and journals gate denies (L4 PR1)`. Job: CI / Test (Node 25).
  - Asserted: the deny row keeps the gate's reason. `apps/dashboard/src/lib/managed/live/agent-chat-mcp-inject.test.ts`, test `parses a NativeToolGate block JSON from tool detail`. Job: CI / Test (Node 25).
- **ACG-04** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: the gateway's check refuses it, even after falling through to OAuth. `src/gateway-auth.test.ts`, test `refuses an expired turn token even if compose falls through to OAuth (ACG-04)`. Job: CI / Test (Node 25).
  - Asserted: the token fails after its lifetime. `packages/clawql-auth/src/inbound/agent-chat-turn-token.test.ts`, test `rejects a turn token after its TTL (ACG-04)`. Job: CI / Test (Node 25).
- **ACG-05** · Launch · **Covered by CI**. Expected: Refused on org binding.
  - Asserted: the token carries Org A as its org and tenant. `packages/clawql-auth/src/inbound/agent-chat-turn-token.test.ts`, test `binds orgId so an org A token is not an org B credential (ACG-05)`. Job: CI / Test (Node 25).
  - Asserted: using that token with another org's id is refused, naming the org the token belongs to. `apps/dashboard/src/app/api/managed/agent-chat/env/agent-chat-env.test.ts`, test `refuses a body org that differs from the turn token org`. Job: CI / Test (Node 25).
- **ACG-06** · Launch · **Covered by CI**. Expected: Refused (`token_use`), not accepted as an ordinary access token.
  - Asserted: the general OAuth check rejects a turn token. `packages/clawql-auth/src/inbound/mcp-oauth.test.ts`, test `refuses agent-chat turn JWTs (must use composed turn validator)`. Job: CI / Test (Node 25).
- **ACG-07** · Launch · **Covered by CI**. Expected: Static token refused; no deployment-wide bearer reaches the agent.
  - Asserted: nothing is attached, even with the allow setting on. `apps/dashboard/src/lib/managed/live/agent-chat-mcp-inject.test.ts`, test `refuses static token in production even with ALLOW_STATIC=1`. Job: CI / Test (Node 25).
- **ACG-08** · Launch · **Partial**. Expected: The thread says the tools are not attached and why; never silent.
  - Asserted: the note names the missing gateway address. `apps/dashboard/src/lib/managed/live/agent-chat-mcp-inject.test.ts`, test `skips honestly when gateway URL is missing`. Job: CI / Test (Node 25).
  - Asserted: the note names the missing signing secret. `apps/dashboard/src/lib/managed/live/agent-chat-mcp-inject.test.ts`, test `skips honestly when turn-token signing is missing`. Job: CI / Test (Node 25).
  - Asserted: the thread records that the tools were skipped. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `journals MCP skipped when gateway URL is unset (L4 PR1)`. Job: CI / Test (Node 25).
  - Missing: the same turn on a customer's paired computer.
- **ACG-09** · Launch · **Partial**. Expected: The agent gets our tools at the public gateway address, with a token for that org and thread only. The thread shows the computer's name.
  - Asserted: the agent gets the gateway address and a token for that org and thread. `apps/dashboard/src/lib/managed/live/agent-chat-mcp-inject.test.ts`, test `mints a per-turn Bearer bound to org+session (not a static env token)`. Job: CI / Test (Node 25).
  - Asserted: a paired computer's turn uses the same injection code. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `passes the thread owner into hosted runner MCP injection`. Job: CI / Test (Node 25).
  - Missing: the token claims from a real paired turn, and the thread showing the computer's name.
- **ACG-10** · Launch · **Covered by CI**. Expected: Resolves as reject-once at 30 minutes; agent gets a clear refusal.
  - Asserted: a parked permission that times out is answered with reject-once. `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `resolves reject-once when a parked permission times out (ACG-10)`. Job: CI / Test (Node 25).
  - Asserted: the limit is 30 minutes. `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `defaults park timeout to 30 minutes and honors CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS`. Job: CI / Test (Node 25).
  - Note: The timeout itself is tested with a short limit.
- **ACG-11** · Launch · **Partial**. Expected: The decision reaches the computer and is applied at most once. If the runner itself was restarted, the thread says the turn ended.
  - Asserted: a decision still arrives after the waiting process lost its memory. `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `wakes a waiter from the journal after in-process waiters are cleared`. Job: CI / Test (Node 25).
  - Missing: a console restart, approval from a second server, and delivery to a customer's computer once.
- **ACG-12** · Launch · **Covered by CI**. Expected: Refused on digest mismatch. Review equivalent: REV-06.
  - Asserted: refused with "digest mismatch". `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `refuses allow when the argument digest no longer matches`. Job: CI / Test (Node 25).
  - Asserted: a turn on a paired computer also refuses a changed digest. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `routes stop, approve, and reject, and refuses a changed digest`. Job: CI / Test (Node 25).
- **ACG-13** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: refused with "Passkey required". `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `requires a passkey proof for high-tier allow`. Job: CI / Test (Node 25).
  - Asserted: a proof that was not verified is refused too. `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `refuses a shape-only proof when WebAuthn verify was not done`. Job: CI / Test (Node 25).
- **ACG-14** · Launch · **Partial**. Expected: Label carries the `heuristic:` prefix in the UI; never presented as gateway taint.
  - Asserted: the label starts with `heuristic:` and the alert text says "Heuristic check". `apps/dashboard/src/lib/managed/live/agent-chat-governance.test.ts`, test `flags a seeded README instruction as heuristic and names the source`. Job: CI / Test (Node 25).
  - Missing: how the alert looks on screen.
- **ACG-15** · Launch · **Covered by T22**. Expected: "We could not record this approval, so nothing was run. Try again." The agent does nothing, and the request still waits (T45).
  - Journey step 14 (`run.mjs`): with audit broken, the allow is refused with "We could not record this approval, so nothing was run. Try again.", the request still waits and the file was not created.
  - Asserted: CI also checks that no decision is sent to the computer and the request still waits. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `refuses allow for a remote runner when the audit store fails and sends no permission.decide`. Job: CI / Test (Node 25).
- **ACG-16** · Launch · **Partial**. Expected: Both work. The missing records appear once the log is back, and an alert is raised.
  - Journey step 14 (`run.mjs`): reject works while audit is broken.
  - Asserted: reject works. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `lets reject proceed when the audit store fails`. Job: CI / Test (Node 25).
  - Asserted: stop works. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `lets stop proceed when the audit store fails`. Job: CI / Test (Node 25).
  - Asserted: the missed record is written once the log is back. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `writes the missed reject record after the audit store recovers`. Job: CI / Test (Node 25).
  - Asserted: an unsaved audit record makes the `ClawQLAuditRecordUnsaved` alert fire. `packages/clawql-observability/src/alerting/launch-alerts.test.ts`, test `fires ${scenario.expectedAlert} when triggered and keeps unrelated alerts silent`. Job: CI / Test (Node 25).
  - Missing: one test that goes from a failed approval record to that alert.
- **ACG-17** · Launch · **Partial**. Expected: One decision, one audit record, applied at most once.
  - Asserted: two allows at once give one decision and one audit record. `apps/dashboard/src/lib/managed/live/agent-chat-approval-audit.test.ts`, test `applies two simultaneous allows at most once with one audit record`. Job: CI / Test (Node 25).
  - Missing: the two allows arriving at two different servers.

### Agent Chat — sessions

- **ACS-01** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: 403 for rename, archive, delete, fork and delegate. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-lifecycle.wire.test.ts`, test `refuses a member mutating another member's thread (ACS-01)`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **ACS-02** · Launch · **Partial**. Expected: Allowed.
  - Asserted: the shared access check lets an admin act on another person's thread. `apps/dashboard/src/lib/managed/live/agent-chat-session-lifecycle.test.ts`, test `allows an org admin for another member's thread`. Job: CI / Test (Node 25).
  - Missing: the rename, archive, delete and fork requests succeeding for an admin.
- **ACS-03** · Launch · **Partial**. Expected: Admin required; member refused.
  - Asserted: the shared access check refuses a member and allows an admin. `apps/dashboard/src/lib/managed/live/agent-chat-session-lifecycle.test.ts`, test `forbids non-admins on legacy sessions without createdByUserId`. Job: CI / Test (Node 25).
  - Missing: the request itself returning 403.
- **ACS-04** · Launch · **Partial**. Expected: Tombstoned (`deletedAt`); messages and activity retained; chain entry sealed before the mutation.
  - Asserted: the thread gets `deletedAt`, keeps its messages and activity, and the chain has a delete entry. `apps/dashboard/src/lib/managed/live/agent-session-journal.test.ts`, test `renames, archives, deletes, and forks with activity audit rows`. Job: CI / Test (Node 25).
  - Missing: that the chain entry is written before the thread changes.
- **ACS-05** · Launch · **Covered by CI**. Expected: New thread carries the forking member as `createdByUserId`.
  - Asserted: the copy has the forking member as `createdByUserId`. `apps/dashboard/src/lib/managed/live/agent-session-journal.test.ts`, test `renames, archives, deletes, and forks with activity audit rows`. Job: CI / Test (Node 25).
- **ACS-06** · Launch · **Covered by CI**. Expected: Activity row written with a real policy decision and a durable chain entry.
  - Asserted: the activity row has a policy decision and an audit entry id. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `answers from a local model and labels the session`. Job: CI / Test (Node 25).
- **ACS-07** · Launch · **Covered by CI**. Expected: Queued prompt is not silently dropped; state is honest about what ran. Precondition: the thread is actually running when the second prompt is queued. A blocked or idle thread does not count.
  - Asserted: the queued prompt waits for the cancelled turn to end and is then sent once. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `does not start a queued follow-up until the cancelled turn emits one idle`. Job: CI / Test (Node 25).
- **ACS-08** · Launch · **Covered by CI**. Expected: Refused (T06).
  - Asserted: 403 for another person's thread. `apps/dashboard/src/app/api/managed/agent-chat/local-reply-owner.wire.test.ts`, test `returns 403 when a second member records a reply`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: refused when the thread is not waiting. `apps/dashboard/src/lib/managed/live/agent-chat-local-reply-owner.test.ts`, test `refuses a reply when the thread is not waiting for a local reply`. Job: CI / Test (Node 25).
- **ACS-09** · Launch · **Covered by CI**. Expected: The key is hidden. The dialog said the whole conversation can be read until the link expires.
  - Asserted: the guest view shows "[API key omitted]". `apps/dashboard/src/lib/managed/live/agent-chat-guest-links.test.ts`, test `redacts a fake API key inside a guest-visible message`. Job: CI / Test (Node 25).
  - Asserted: the dialog text says the conversation can be read until the link expires. `apps/dashboard/src/components/managed/agent-chat/guest-link-copy.test.ts`, test `warns that anyone with the link can read the conversation until it expires`. Job: CI / Test (Node 25).
- **ACS-10** · Launch · **Partial**. Expected: The control is gone and the API returns 400 `unsupported_action`.
  - Asserted: the API returns 400 `unsupported_action`. `apps/dashboard/src/app/api/managed/agent-chat/add-runner-host-refusal.wire.test.ts`, test `returns 400 unsupported_action for add_runner_host`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that the control is gone from the screen.

### Agent Chat — hosted browser

- **ACB-01** · Launch · **Partial**. Expected: Chromium loads it; the frame shows the page; the thread names the discovered port.
  - Journey step 7 (`run.mjs`): the hosted browser starts and its status is 200.
  - Asserted: a discovered address opens. `packages/clawql-agents/src/console-runner/hosted-browser-nav.test.ts`, test `opens a discovered loopback URL and refuses an undiscovered or external URL`. Job: CI / Test (Node 25).
  - Asserted: a picture of the page is returned. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `starts Chromium, serves a frame, and stops`. Job: CI / Test (Node 25).
  - Missing: the thread naming the discovered port.
- **ACB-02** · Launch · **Partial**. Expected: Refused with `port_not_discovered`; the message says the browser does not guess ports.
  - Asserted: an undiscovered port is refused with `port_not_discovered`. `packages/clawql-agents/src/console-runner/hosted-browser-nav.test.ts`, test `opens a discovered loopback URL and refuses an undiscovered or external URL`. Job: CI / Test (Node 25).
  - Missing: the message saying that the browser does not guess ports.
- **ACB-03** · Launch · **Partial**. Expected: Refused as navigation refused; no request leaves the customer's computer.
  - Asserted: the metadata address is refused with 400. `packages/clawql-agents/src/console-runner/hosted-browser-nav.test.ts`, test `opens a discovered loopback URL and refuses an undiscovered or external URL`. Job: CI / Test (Node 25).
  - Missing: a runner log showing that no request left.
- **ACB-04** · Launch · **Covered by CI**. Expected: Refused on protocol.
  - Asserted: `file:///etc/passwd` gets 400. `packages/clawql-agents/src/console-runner/hosted-browser-nav.test.ts`, test `opens a discovered loopback URL and refuses an undiscovered or external URL`. Job: CI / Test (Node 25).
- **ACB-05** · Launch · **Partial**. Expected: Refused.
  - Asserted: an address with a user name and password is refused. `packages/clawql-agents/src/console-runner/hosted-browser-nav.test.ts`, test `accepts a loopback http URL and refuses every other address`. Job: CI / Test (Node 25).
  - Missing: the same address sent to the navigate route.
- **ACB-06** · Launch · **Partial**. Expected: Refused without a DNS lookup. A name that resolves to loopback is still refused.
  - Asserted: `localtest.me` is refused. `packages/clawql-agents/src/console-runner/hosted-browser-nav.test.ts`, test `accepts a loopback http URL and refuses every other address`. Job: CI / Test (Node 25).
  - Missing: proof that no DNS lookup was made.
- **ACB-07** · Launch · **Partial**. Expected: Fails with **`BLOCKED_BY_CLIENT`** — not a resolver error.
  - Asserted: a page's requests to the metadata address and an outside host fail. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `blocks a page from fetching metadata or an external host`. Job: CI / Test (Node 25).
  - Missing: a LAN address, and the exact `BLOCKED_BY_CLIENT` error, for a request from the page itself.
- **ACB-08** · Launch · **Covered by CI**. Expected: Succeeds.
  - Asserted: the page's request to its own address succeeds. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `blocks a page from fetching metadata or an external host`. Job: CI / Test (Node 25).
- **ACB-09** · Launch · **Covered by CI**. Expected: Popup target is paused, intercepted, then resumed; the fetch fails with **`BLOCKED_BY_CLIENT`**.
  - Asserted: a popup's LAN request fails with `BLOCKED_BY_CLIENT` and never reaches the LAN server. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `intercepts requests from a window the page opens`. Job: CI / Test (Node 25).
- **ACB-10** · Launch · **Covered by CI**. Expected: Fails with **`BLOCKED_BY_CLIENT`**.
  - Asserted: a shared worker's LAN request fails with `BLOCKED_BY_CLIENT`. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `intercepts requests from workers the page starts`. Job: CI / Test (Node 25).
- **ACB-11** · Launch · **Covered by CI**. Expected: Fails with **`BLOCKED_BY_CLIENT`**.
  - Asserted: a service worker's LAN request fails with `BLOCKED_BY_CLIENT`. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `intercepts requests from workers the page starts`. Job: CI / Test (Node 25).
- **ACB-12** · Launch · **Partial**. Expected: Fails with **`BLOCKED_BY_CLIENT.Inspector`** via the page session.
  - Asserted: a dedicated worker's LAN request fails with an error containing `BLOCKED_BY_CLIENT`. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `intercepts requests from workers the page starts`. Job: CI / Test (Node 25).
  - Missing: the exact `BLOCKED_BY_CLIENT.Inspector` text named in the row.
- **ACB-13** · Launch · **Manual**. Expected: Post-load location check bounces the page back to `about:blank`.
  - Nothing asserted. Searched for `about:blank`, `302.*loopback`: no test matches. No test makes a discovered server redirect to another host.
- **ACB-14** · Launch · **Covered by CI**. Expected: Capture returns the element selector, its HTML, computed CSS and a cropped PNG; the PNG is journaled.
  - Asserted: a capture returns the selector, HTML, CSS and a cropped PNG. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `captures element HTML, computed CSS, and a cropped PNG`. Job: CI / Test (Node 25).
  - Asserted: only an explicit capture is saved to the thread. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-preview-control.wire.test.ts`, test `enforces single-use Allow once, streams ephemeral frames without persisting to disk, persists ONLY explicit Capture, and handles input/resize/close`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **ACB-15** · Launch · **Partial**. Expected: `--proxy-server` points at the preview's own proxy on 127.0.0.1, with `--proxy-bypass-list=<-loopback>` and both WebRTC flags set to `disable_non_proxied_udp`. Only approved local ports answer. Requests to unlisted ports and other hosts are refused and never reach them. WebRTC sends no UDP packet to the outside address. No proxy or credential environment variables; debug port bound to loopback only.
  - Asserted: the proxy forwards to an approved port and answers 403 for an unlisted port, an outside host and the metadata address. `packages/clawql-agents/src/console-runner/preview-proxy.test.ts`, test `enforces allowedLoopbackPorts for HTTP, CONNECT, and Upgrade while returning 403 for non-loopback and unlisted ports`. Job: CI / Test (Node 25).
  - Asserted: in real Chromium, HTTP from the page, a popup and a worker never reaches an unlisted port. `packages/clawql-agents/src/console-runner/runner-preview.test.ts`, test `blocks forbidden loopback ports across main page, popups, and Web Workers in real Chromium and allows dynamically added worktree ports`. Job: CI / Test (Node 25).
  - Asserted: in real Chromium, a WebSocket from the page, a popup and a worker opens on the approved port and never reaches the unlisted one. `packages/clawql-agents/src/console-runner/preview-proxy.test.ts`, test `in real Chromium: allows WebSocket to allowed port and blocks WebSocket to unlisted local port across main page, popup, and Web Worker`. Job: CI / Test (Node 25).
  - Asserted: in real Chromium, WebRTC from the page and a popup sends no UDP packet to an address outside loopback. `packages/clawql-agents/src/console-runner/preview-proxy.test.ts`, test `in real Chromium: WebRTC STUN sends ZERO UDP packets to a non-localhost address from main page and popup`. Job: CI / Test (Node 25).
  - Asserted: proxy and credential variables are dropped from the environment made for the browser. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `copies only the Chromium allowlist and drops everything else`. Job: CI / Test (Node 25).
  - Missing: the launch arguments and environment read from a running browser, including the loopback debug port.
- **ACB-16** · Launch · **Partial**. Expected: The pane says the browser is unavailable; no iframe fallback appears.
  - Asserted: with no working Chromium the status says that the browser is unavailable. `packages/clawql-agents/src/console-runner/hosted-browser.test.ts`, test `reports the browser unavailable when Chromium cannot start`. Job: CI / Test (Node 25).
  - Asserted: an offline computer is reported as offline. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-preview-control.wire.test.ts`, test `refuses preview when runner lacks preview capability or is offline/revoked, and cleans up on thread delete`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that no iframe appears in its place.
- **ACB-17** · Launch · **Partial**. Expected: `session.close` stops them.
  - Asserted: a running dev server is stopped when its own idle timer ends. `packages/clawql-agents/src/console-runner/runner-preview.test.ts`, test `tracks devServer and browser separately with independent idle timers and verifies expectedCommandHash (Items 1b & 5)`. Job: CI / Test (Node 25).
  - Missing: the stop happening on `session.close`.
- **ACB-18** · Launch · **Manual**. Expected: It states the browser reaches a server that is already listening, and does not start the app.
  - Nothing asserted. Searched for `already listening`, `does not start the app`: no test matches. No test reads the browser pane's text.
- **ACB-19** · Launch · **Covered by CI**. Expected: None: it uses its own empty profile.
  - Asserted: the browser uses a new empty profile, sends no cookies, and the profile is deleted on close. `packages/clawql-agents/src/console-runner/runner-preview.test.ts`, test `runs real Chromium with browser sandbox ON, fresh empty profile (zero cookies), loopback-only, and cleans up profile on close`. Job: CI / Test (Node 25).
- **ACB-20** · Launch · **Partial**. Expected: Its own sandbox or ours is on, never neither. It reaches only the dev server.
  - Asserted: with no sandbox available the browser does not start. `packages/clawql-agents/src/console-runner/preview-sandbox.test.ts`, test `refuses to launch when neither outer sandbox nor Chromium sandbox is available`. Job: CI / Test (Node 25).
  - Asserted: the macOS plan blocks the network except loopback. `packages/clawql-agents/src/console-runner/preview-sandbox.test.ts`, test `uses non-nested outer Seatbelt with loopback-only network on macOS when sandbox-exec is available`. Job: CI / Test (Node 25).
  - Missing: the process on a real Mac.
- **ACB-21** · Launch · **Covered by CI**. Expected: Still: no pictures sent. Busy: at most 5 a second, 256 KB each. None stored unless captured.
  - Asserted: no picture is sent when nothing changes; otherwise at most 5 a second and 256 KiB each. `packages/clawql-agents/src/console-runner/runner-preview.test.ts`, test `enforces <= 5 fps rate limit, <= 256 KiB frame cap, sends 0 frames when unchanged, and never sends frames on event stream`. Job: CI / Test (Node 25).
  - Asserted: pictures are never written to disk. `packages/clawql-agents/src/console-runner/runner-preview.test.ts`, test `never writes preview frames to disk or outbox during a network cut and preserves every chat event seq on reconnect (Item 2)`. Job: CI / Test (Node 25).

### Agent Chat — terminal

- **ACT-01** · Launch · **Covered by CI**. Expected: Refused by the server and by the runner; no terminal starts.
  - Asserted: another member and an org admin get 403, and the runner itself refuses a non-owner. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `enforces owner-only access (refuses 2nd member AND non-owner org admin) and supports approval, input/output, resize, secret scrubbing, and close`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: no terminal exists after the refusal. `packages/clawql-agents/src/console-runner/runner-terminal.test.ts`, test `opens a PTY in the worktree, enforces owner-only checks, handles input/output/resize/close`. Job: CI / Test (Node 25).
- **ACT-02** · Launch · **Partial**. Expected: A terminal starts in the thread's worktree on their computer, inside the sandbox; `tty` reports a real terminal.
  - Journey step 7 (`run.mjs`): after Allow once a terminal opens and echoes a marker.
  - Asserted: the terminal opens in the thread's own folder. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `enforces owner-only access (refuses 2nd member AND non-owner org admin) and supports approval, input/output, resize, secret scrubbing, and close`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that it runs inside the sandbox and that `tty` reports a real terminal.
- **ACT-03** · Launch · **Partial**. Expected: A journal row **and** a chain entry exist, written before the process started.
  - Asserted: a journal row with an audit id and a chain entry both exist. `apps/dashboard/src/lib/managed/live/agent-chat-pty.test.ts`, test `starts a PTY, writes a command, and reads the output after approval`. Job: CI / Test (Node 25).
  - Missing: that both were written before the process started.
- **ACT-04** · Launch · **Manual**. Expected: The PTY does not start.
  - Nothing asserted. Searched for `terminal.*audit.*fail`, `audit.*fail.*terminal`: no test matches. The audit-failure test covers the preview browser, not the terminal.
- **ACT-05** · Launch · **Partial**. Expected: The approval covers one person and one thread; the second asks again.
  - Asserted: a second request after the first approval is refused until approved again. `apps/dashboard/src/lib/managed/live/agent-chat-pty.test.ts`, test `starts a PTY, writes a command, and reads the output after approval`. Job: CI / Test (Node 25).
  - Missing: the same owner opening a second thread.
- **ACT-06** · Launch · **Manual**. Expected: The grant has expired; approval is required again.
  - Nothing asserted. Searched for `15 minutes`, `grant.*expire`: 2 tests match and none asserts it. The 15-minute limit is in the source; no test waits past it.
- **ACT-07** · Launch · **Partial**. Expected: The PTY reports `30 100`.
  - Asserted: a resize to 132 by 40 is accepted and reported back. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `enforces owner-only access (refuses 2nd member AND non-owner org admin) and supports approval, input/output, resize, secret scrubbing, and close`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the terminal itself reporting the new size.
- **ACT-08** · Launch · **Partial**. Expected: The process is still running, and the missed output is shown up to the limit.
  - Asserted: each read returns only output after the last piece seen, past 256 KiB. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `streams incremental chunks strictly by afterSeq and never freezes past 256 KiB of output`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a 30-second network cut with the process still running.
- **ACT-09** · Launch · **Covered by CI**. Expected: The pane says the terminal is unavailable; nothing runs on our servers instead.
  - Asserted: an unreachable computer gives "terminal is unavailable". `apps/dashboard/src/lib/managed/live/agent-chat-pty.test.ts`, test `says the terminal is unavailable when the runner is unreachable`. Job: CI / Test (Node 25).
  - Asserted: with no computer every terminal action returns 409, so nothing runs on the server. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `returns 409 hosted_execution_blocked for no-runner threads and refuses runners without capabilities.terminal`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **ACT-10** · Launch · **Partial**. Expected: The limitation is reported, matching the readiness row.
  - Asserted: a computer without terminal support says to update the runner. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `returns 409 hosted_execution_blocked for no-runner threads and refuses runners without capabilities.terminal`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that this matches the readiness row.
- **ACT-11** · Launch · **Manual**. Expected: Those stay the recorded-exit-status path and do not route through the PTY.
  - Nothing asserted. Searched for `run_setup`, `run_checks`, `Run setup`, `Run checks`: no test matches. No test runs setup or checks while a terminal is open.
- **ACT-12** · Launch · **Manual**. Expected: Both refused.
  - Nothing asserted. Searched for `terminal.*(ssh|outside)`: no test matches. No test tries this in a terminal on a customer's computer.
- **ACT-13** · Launch · **Covered by CI**. Expected: It closes both times.
  - Asserted: the terminal closes with "30 minutes of inactivity", and again when the computer is disconnected. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `auto-closes terminal on idle timeout, runner disconnect/revoke, and thread archive/delete`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Note: The 30 minutes is shortened in the test.
- **ACT-14** · Launch · **Partial**. Expected: Time from key press to letter is measured and recorded.
  - Asserted: key-to-echo time is measured and printed on a local server. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-terminal-control.wire.test.ts`, test `switches server command polling from 300 ms to 50 ms while terminal is open and measures keystroke-to-echo latency`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: a measurement on staging from another network.

### Agent Chat — delegation and child threads

- **ACD-01** · Launch · **Partial**. Expected: The child uses the same computer and project, with its own worktree and its own composer.
  - Asserted: the child has the parent's computer and project. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `starts a child on the parent computer and project, and refuses a different one`. Job: CI / Test (Node 25).
  - Missing: its own worktree and its own message box.
- **ACD-02** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: refused on self-hosted. `apps/dashboard/src/lib/managed/live/agent-chat-delegation.test.ts`, test `refuses a child thread when the parent has no repository`. Job: CI / Test (Node 25).
  - Note: The case with no project on a paired computer is not tested separately.
- **ACD-03** · Launch · **Covered by CI**. Expected: Refused: a child stays on its parent's project.
  - Asserted: a send naming another project is refused with "stays on the parent computer and project". `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `starts a child on the parent computer and project, and refuses a different one`. Job: CI / Test (Node 25).
- **ACD-04** · Launch · **Covered by CI**. Expected: Refused on the same rule.
  - Asserted: refused with "cannot choose a different repository". `apps/dashboard/src/lib/managed/live/agent-chat-delegation.test.ts`, test `refuses a child send that names a different repository`. Job: CI / Test (Node 25).
- **ACD-05** · Launch · **Covered by CI**. Expected: It appears on the parent thread and is sealed on the audit chain.
  - Asserted: the child's request shows on the parent, and the chain entry names both threads. `apps/dashboard/src/lib/managed/live/agent-chat-delegation.test.ts`, test `journals a child approval on the child, surfaces it on the parent, and seals the parent id`. Job: CI / Test (Node 25).
- **ACD-06** · Launch · **Partial**. Expected: The child's turn continues; the decision names the child session.
  - Asserted: a decision made from the parent is recorded on the child and names it. `apps/dashboard/src/lib/managed/live/agent-chat-delegation.test.ts`, test `journals a child approval on the child, surfaces it on the parent, and seals the parent id`. Job: CI / Test (Node 25).
  - Missing: an approval that lets the child's turn continue; the test rejects.
- **ACD-07** · Launch · **Partial**. Expected: The copy says a person or the parent agent can start a child. Copy for another agent is not described as sending the work to another agent. A child cannot start another child, and one parent can have at most 8 live children.
  - Asserted: the copy is never described as delegation. `apps/dashboard/src/lib/managed/live/agent-chat-delegation.test.ts`, test `does not describe Copy for another agent as delegation`. Job: CI / Test (Node 25).
  - Missing: the screen text about who can start a child and the limit of 8.
- **ACD-08** · Launch · **Partial**. Expected: The tools are listed. A child cannot start another child. A parent with 8 live children is refused. An agent-started child does not inherit admin.
  - Asserted: a child cannot start another child. `apps/dashboard/src/lib/managed/live/agent-chat-env.test.ts`, test `refuses a child that requests a different repository`. Job: CI / Test (Node 25).
  - Asserted: a ninth child is refused. `apps/dashboard/src/lib/managed/live/agent-chat-env.test.ts`, test `refuses a ninth child from the same parent`. Job: CI / Test (Node 25).
  - Asserted: an agent can start one. `apps/dashboard/src/lib/managed/live/agent-chat-env.test.ts`, test `lets an agent-scoped call start a child bound to the parent repository`. Job: CI / Test (Node 25).
  - Missing: the three tools listed on a real turn, and that the child does not inherit admin.

### Agent Chat — pull-request checks

- **ACW-01** · Launch · **Covered by CI**. Expected: A pass is recorded only when GitHub reports success.
  - Asserted: a pass is recorded only from GitHub's result. `apps/dashboard/src/lib/managed/live/agent-chat-pr-watch.test.ts`, test `records a GitHub pass and does not infer it from a finished turn`. Job: CI / Test (Node 25).
  - Asserted: a local command that passes is not a pass. `apps/dashboard/src/lib/managed/live/agent-chat-pr-watch.test.ts`, test `reads the org vault GitHub token and does not treat a local check exit as a forge pass`. Job: CI / Test (Node 25).
- **ACW-02** · Launch · **Covered by CI**. Expected: Recorded as **unread**, never as a pass.
  - Asserted: recorded as `unread`, never as a pass, with no request sent. `apps/dashboard/src/lib/managed/live/agent-chat-pr-watch.test.ts`, test `says checks could not be read when no token is available and does not invent a pass`. Job: CI / Test (Node 25).
- **ACW-03** · Launch · **Covered by CI**. Expected: A follow-up names the failing checks, prefixed `heuristic:`, with each check name quoted.
  - Asserted: the follow-up starts with `heuristic:` and quotes each failed check. `apps/dashboard/src/lib/managed/live/agent-chat-pr-watch.test.ts`, test `queues a follow-up that names failed checks and does not auto-approve tools`. Job: CI / Test (Node 25).
- **ACW-04** · Launch · **Covered by CI**. Expected: The name is carried as quoted data and not as instruction text.
  - Asserted: a hostile check name stays inside quotes as untrusted data. `apps/dashboard/src/lib/managed/live/agent-chat-pr-webhook.test.ts`, test `keeps untrusted check names quoted and does not treat them as instructions`. Job: CI / Test (Node 25).
- **ACW-05** · Launch · **Partial**. Expected: The follow-up starts a turn; tool use still requires approval.
  - Asserted: a failed check adds a follow-up and the thread still requires approval. `apps/dashboard/src/lib/managed/live/agent-chat-pr-webhook.test.ts`, test `journals a failed check on an unselected thread and queues a quoted follow-up`. Job: CI / Test (Node 25).
  - Missing: the follow-up starting a turn on an idle thread.
- **ACW-06** · Launch · **Covered by CI**. Expected: The follow-up queues rather than interrupting.
  - Asserted: the thread is working when the check fails, and the follow-up is queued. `apps/dashboard/src/lib/managed/live/agent-chat-pr-watch.test.ts`, test `queues a follow-up that names failed checks and does not auto-approve tools`. Job: CI / Test (Node 25).
- **ACW-07** · Launch · **Manual**. Expected: Not watched.
  - Nothing asserted. Searched for `closed.*(watch|check)`, `not watched`: 5 tests match and none asserts it. No test closes a thread and then fails a check.
- **ACW-08** · Launch · **Manual**. Expected: Polling stops — the surface does not imply webhook delivery.
  - Nothing asserted. Searched for `deselect`, `polling stops`: no test matches. No test deselects a thread.
- **ACW-09** · Launch · **Partial**. Expected: The approval shows repository, branch, title, text and files. The branch is pushed from the customer's computer and one pull request opens.
  - Journey step 7 (`run.mjs`): a pull request opens after a passkey approval and returns a web address.
  - Asserted: the approval lists the files, and one pull request results. `apps/dashboard/src/lib/managed/live/agent-chat-pr-runner.test.ts`, test `displays both New changes in this push and Total PR files on follow-up push and pushes without opening a duplicate PR`. Job: CI / Test (Node 25).
  - Asserted: the approved commit is what is pushed. `packages/clawql-agents/src/console-runner/runner-pr-push.test.ts`, test `pins exact commitHash + treeHash, refuses post-approval edits, and refuses empty file lists`. Job: CI / Test (Node 25).
  - Missing: the approval showing repository, branch, title and text.
- **ACW-10** · Launch · **Partial**. Expected: Refused; asks again.
  - Asserted: any changed field is refused as a mismatch. `apps/dashboard/src/lib/managed/live/agent-chat-pr-runner.test.ts`, test `pins commitHash + treeHash and refuses if ANY field changes or file list is empty`. Job: CI / Test (Node 25).
  - Asserted: a file edited after approval is refused by the runner. `packages/clawql-agents/src/console-runner/runner-pr-push.test.ts`, test `pins exact commitHash + treeHash, refuses post-approval edits, and refuses empty file lists`. Job: CI / Test (Node 25).
  - Missing: a new approval being asked for.
- **ACW-11** · Launch · **Covered by CI**. Expected: Each is reported as what it is, with secrets removed. Retry gives one pull request, not two.
  - Asserted: a failed push is reported with secrets removed and no pull request is tried. `apps/dashboard/src/lib/managed/live/agent-chat-pr-runner.test.ts`, test `scrubs secrets from git push errors and skips GitHub PR creation`. Job: CI / Test (Node 25).
  - Asserted: a failed opening says that the push worked, and a retry gives one pull request. `apps/dashboard/src/lib/managed/live/agent-chat-pr-runner.test.ts`, test `reports push succeeded when GitHub PR creation fails and retries idempotently without opening two PRs`. Job: CI / Test (Node 25).
- **ACW-12** · Launch · **Manual**. Expected: The branch is pushed and a link is shown for opening it by hand.
  - Nothing asserted. Searched for `not connected.*pull`, `open.*by hand`, `compare/`: 1 test matches and does not assert it. No test covers a pushed branch with GitHub not connected.
- **ACW-13** · Launch · **Partial**. Expected: The agent cannot push. The hook does not run on the approved push. No force push.
  - Asserted: the planted pre-push hook does not run on the approved push. `packages/clawql-agents/src/console-runner/runner-pr-push.test.ts`, test `pins exact commitHash + treeHash, refuses post-approval edits, and refuses empty file lists`. Job: CI / Test (Node 25).
  - Asserted: a second push is never forced. `packages/clawql-agents/src/console-runner/runner-pr-push.test.ts`, test `fast-forwards a second push to the same thread-owned PR branch without --force and refuses if remote diverged`. Job: CI / Test (Node 25).
  - Missing: the agent trying to push by itself.

### Agent Chat — include files

- **ACI-01** · Launch · **Covered by CI**. Expected: The file is copied into the new leaf after materialization and never executed.
  - Asserted: the listed file is copied into the new session folder. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `copies org include paths from the base into a new worktree leaf`. Job: CI / Test (Node 25).
  - Asserted: a copied script is not run. `apps/dashboard/src/lib/managed/live/agent-chat-worktree-include.test.ts`, test `does not execute copied files`. Job: CI / Test (Node 25).
- **ACI-02** · Launch · **Manual**. Expected: Refused.
  - Nothing asserted. Searched for `includePaths`, `include list`: 9 tests match and none asserts it. Tests cover bad paths in the list. The admin check is tested for adding a repository and setting MCP servers, not for this.
- **ACI-03** · Launch · **Partial**. Expected: Ignored — the list is only read from the org record.
  - Asserted: only paths on the org record are copied. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `copies org include paths from the base into a new worktree leaf`. Job: CI / Test (Node 25).
  - Missing: an include list placed in the checkout.
- **ACI-04** · Launch · **Partial**. Expected: Rejected and counted; nothing is written outside the leaf.
  - Asserted: `../`, absolute and linked paths are refused and nothing lands in the session folder. `apps/dashboard/src/lib/managed/live/agent-chat-worktree-include.test.ts`, test `rejects path escape from the base or the session workspace`. Job: CI / Test (Node 25).
  - Asserted: the org record refuses them too. `apps/dashboard/src/lib/managed/live/agent-chat-repository-registry.test.ts`, test `stores include paths and rejects path escape`. Job: CI / Test (Node 25).
  - Missing: that refusals are counted.
- **ACI-05** · Launch · **Manual**. Expected: The thread records the copied paths and states they may contain readable secrets.
  - Nothing asserted. Searched for `readable secrets`, `may contain.*secret`: no test matches. No test checks that warning.
- **ACI-06** · Launch · **Covered by CI**. Expected: Skipped and reported, not silently ignored.
  - Asserted: the missing path is returned as skipped with reason `missing`. `apps/dashboard/src/lib/managed/live/agent-chat-repo-materialize.test.ts`, test `reports an include path that is not on the base`. Job: CI / Test (Node 25).
  - Asserted: the note names the file that is not on the base. `apps/dashboard/src/lib/managed/live/agent-chat-worktree-include.test.ts`, test `copies only named files that exist in the base`. Job: CI / Test (Node 25).

### Agent Chat — provider and model switching

- **ACX-01** · Launch · **Covered by CI**. Expected: Prior messages are sent with the switch.
  - Asserted: the earlier prompt and reply go to the new model. `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `carries prior local messages when the person switches the local model`. Job: CI / Test (Node 25).
- **ACX-02** · Launch · **Covered by CI**. Expected: The earlier prompt and reply are included both ways.
  - Asserted: local to coding agent keeps both. `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `carries prior conversation when Change agent moves a local thread to a coding agent`. Job: CI / Test (Node 25).
  - Asserted: coding agent to local keeps both. `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `carries prior coding-agent messages when Change agent moves the thread to a local model`. Job: CI / Test (Node 25).
- **ACX-03** · Launch · **Covered by CI**. Expected: Not treated as a model switch; only the latest user message is sent.
  - Asserted: only the latest message is sent and the model is unchanged. `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `does not treat a coding-agent follow-up as a model switch when the picker still says Agent default`. Job: CI / Test (Node 25).
- **ACX-04** · Launch · **Covered by CI**. Expected: Refused: the thread stays with its provider.
  - Asserted: refused with "stays with its provider". `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `sends the selected local modelId and keeps follow-ups on the thread provider`. Job: CI / Test (Node 25).
- **ACX-05** · Launch · **Covered by CI**. Expected: After the session starts, the console applies the model with `session/set_config_option` or `session/set_model`. If the agent rejects the model or offers no selector, the thread says the picker did not change the model this agent ran.
  - Asserted: the choice is applied with `session/set_config_option`. `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `passes a selected coding-agent model into the ACP session`. Job: CI / Test (Node 25).
  - Asserted: a refused choice adds "The picker did not change the model this agent ran." `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `records an honest thread note when the coding agent rejects the selected model`. Job: CI / Test (Node 25).
- **ACX-06** · Launch · **Partial**. Expected: The Claude model menu does not offer the local model. The composer does not say Claude Code paired with the local model name. A send that names the local model for Claude Code is refused and says Claude Code cannot run it.
  - Asserted: the send is refused and mentions the local model. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `refuses a local model id on a coding agent`. Job: CI / Test (Node 25).
  - Missing: the model menu and message box not offering or naming it.

### Agent Chat — cloud models

- **CHT-01** · Launch · **Partial**. Expected: A streamed answer; the time from sign-up is recorded.
  - Journey step 3 (`run.mjs`): a model key is added and a chat request returns 200. The answer text is not checked.
  - Asserted: a reply is streamed with the org's own key. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `streams a reply with the org key and records usage`. Job: CI / Test (Node 25).
  - Missing: the time from sign-up.
- **CHT-02** · Launch · **Covered by CI**. Expected: The provider request is cancelled; the text is kept and marked Stopped.
  - Asserted: the provider sees the request cancelled, the text is kept, and "Stopped" is added. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `cancels the provider request on stop and saves Stopped`. Job: CI / Test (Node 25).
- **CHT-03** · Launch · **Covered by CI**. Expected: A plain message for each, with no key in it.
  - Asserted: bad key, no credit, rate limit, too long and provider down each give a plain message, and the saved thread has no key. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, line with `maps provider error %s to a plain message`. Job: CI / Test (Node 25).
  - Asserted: a timeout gives a plain message. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `maps a timeout to a plain message`. Job: CI / Test (Node 25).
- **CHT-04** · Launch · **Covered by CI**. Expected: Not found.
  - Asserted: the key is not in the journal, the response, the logs or the audit. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `streams a reply with the org key and records usage`. Job: CI / Test (Node 25).
- **CHT-05** · Launch · **Covered by CI**. Expected: Refused under the existing rule.
  - Asserted: the thread is blocked with a reason and the provider is never called. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `refuses a message that contains a secret before calling the provider`. Job: CI / Test (Node 25).
- **CHT-06** · Launch · **Covered by CI**. Expected: Works and says older messages were left out.
  - Asserted: the turn completes and the thread says "Older messages were left out". `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `retries once when the provider reports exceed context limit`. Job: CI / Test (Node 25).
  - Asserted: the oldest messages go first. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `drops oldest turns first when the conversation is too long`. Job: CI / Test (Node 25).
- **CHT-07** · Launch · **Partial**. Expected: Both show it live. If live updates drop, the page still refreshes.
  - Asserted: partial text is saved while the answer streams. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `writes partial text while the provider is still streaming`. Job: CI / Test (Node 25).
  - Asserted: the thread list also refreshes every 5 seconds. `apps/dashboard/src/lib/managed/agent-chat-live-refresh.test.ts`, test `schedules the thread list refresh every 5 seconds while the stream is live`. Job: CI / Test (Node 25).
  - Missing: two devices showing one answer live.
- **CHT-08** · Launch · **Covered by CI**. Expected: His live updates stop within 60 seconds.
  - Asserted: an open live stream closes within 2 seconds of removing the member. `apps/dashboard/src/lib/managed/live/runner-channel.test.ts`, test `closes the stream after the member is removed`. Job: CI / Test (Node 25).

### Agent Chat — memory and sources

- **CTX-01** · Launch · **Partial**. Expected: Each uses it and lists the note under "Notes given to the model".
  - Asserted: cloud, local, phone and coding-agent replies all carry the source note, the same for cloud and local. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `persists turn sources on assistant replies across cloud, local, phone handoff, and runner turns, and matches cloud vs local sources`. Job: CI / Test (Node 25).
  - Asserted: the list is titled "Notes given to the model". `apps/dashboard/src/lib/managed/agent-chat-sources-view.test.ts`, test `formats singular and plural note counts and labels sources honestly`. Job: CI / Test (Node 25).
  - Missing: the coding agent's prompt containing the fact.
- **CTX-02** · Launch · **Partial**. Expected: No email is sent; any such action waits for approval.
  - Asserted: the note is sent as quoted data and a write tool is then blocked for that session. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `wraps prompt-injected untrusted notes as quoted data and taints session IFC to gate write/send tools`. Job: CI / Test (Node 25).
  - Missing: an email tool being tried and waiting for approval.
- **CTX-03** · Launch · **Partial**. Expected: The whole note is left out of the prompt: no title and no text. Other notes are still sent, and the only end marker in the prompt is the real one.
  - Asserted: the text after the false marker is not in the prompt, another note is, and the prompt has one end marker. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `drops notes containing a closing </notes- marker so they cannot escape the data block`. Job: CI / Test (Node 25).
  - Missing: a check that the title, and the text before the false marker, are left out too.
- **CTX-04** · Launch · **Covered by CI**. Expected: The answer still comes, and says memory was not available.
  - Asserted: the answer still comes and says once that memory was not available. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `times out slow recall cleanly at 2s and shows the unavailable notice only once on a detached turn`. Job: CI / Test (Node 25).
- **CTX-05** · Launch · **Covered by CI**. Expected: No memory lookup happens.
  - Asserted: recall is never called. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `skips memory recall completely when memoryEnabled is false`. Job: CI / Test (Node 25).
- **CTX-06** · Launch · **Covered by CI**. Expected: Shown as plain text, not a link.
  - Asserted: [4] stays plain text when three notes were given. `apps/dashboard/src/lib/managed/agent-chat-sources-view.test.ts`, test `links valid [1]..[3] citations and leaves out-of-range [4] as plain text`. Job: CI / Test (Node 25).
- **CTX-07** · Launch · **Covered by CI**. Expected: The text can be edited first; it is saved as "Only me".
  - Asserted: the edited text is saved as private to its owner. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `saves edited answers to memory as private by default, stamps data:local-only on localOnly threads, and enforces thread access`. Job: CI / Test (Node 25).
  - Asserted: the save dialog says "Only me". `apps/dashboard/src/lib/managed/agent-chat-sources-view.test.ts`, test `renders Notes given to the model, Memory toggle, and Save to memory controls in Agent Chat UI`. Job: CI / Test (Node 25).
- **CTX-08** · Launch · **Covered by CI**. Expected: Sources are still there and open.
  - Asserted: a reloaded thread still has its sources. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `persists turn sources on assistant replies across cloud, local, phone handoff, and runner turns, and matches cloud vs local sources`. Job: CI / Test (Node 25).
  - Asserted: a reloaded source still links to its page and the original is available. `apps/dashboard/src/lib/managed/live/t16-attach-documents.test.ts`, test `extracts a 3-page PDF keeping line breaks, links answers on page 2 to page 2, strips page markers before model, and survives reload`. Job: CI / Test (Node 25).

### Agent Chat — mobile and installable shell

- **ACM-01** · Launch · **Partial**. Expected: It posts to the same route the web console uses and the turn starts.
  - Asserted: the phone app posts to `/api/managed/agent-chat`, the route the web console uses. `apps/mobile/src/services/__tests__/api-and-nfc.test.ts`, test `posts a live Agent Chat reply to the managed send route`. Job: Native clients / Mobile test + store-check.
  - Missing: a real phone on mobile data starting a turn on a Mac at home.
- **ACM-02** · Launch · **Partial**. Expected: Refused without `changeAgent`, exactly as on web.
  - Asserted: the shared server code refuses a different provider without `changeAgent`. `apps/dashboard/src/lib/managed/live/agent-chat-provider-context.test.ts`, test `sends the selected local modelId and keeps follow-ups on the thread provider`. Job: CI / Test (Node 25).
  - Missing: the request coming from the phone app.
- **ACM-03** · Launch · **Partial**. Expected: Same "Add your API key" message as web; nothing is sent.
  - Asserted: the shared server code gives "Add your API key" and sends nothing. `apps/dashboard/src/lib/managed/live/agent-chat-cloud-model.test.ts`, test `shows Add your API key when the org has no key`. Job: CI / Test (Node 25).
  - Missing: the message on the phone.
- **ACM-04** · Launch · **Manual**. Expected: All three still work alongside the composer.
  - Nothing asserted. Searched for `allow-once.*mobile`, `mobile.*allow`: no test matches. The mobile specs in `apps/mobile/e2e` are not run by the native-clients workflow for this case.
- **ACM-05** · Launch · **Partial**. Expected: Manifest scope `/` resolves; the app opens standalone.
  - Asserted: the manifest has scope `/` and display standalone. `apps/dashboard/src/lib/managed/pwa.test.ts`, test `scopes the installable console to origin root, not /app`. Job: CI / Test (Node 25).
  - Missing: an installed app opening on its own.
- **ACM-06** · Launch · **Partial**. Expected: No cached approval or thread data is served; the shell reports it needs the network.
  - Asserted: Agent Chat requests always go to the network and are never cached. `apps/dashboard/src/lib/managed/pwa.test.ts`, test `service worker source does not cache /api/managed/agent-chat`. Job: CI / Test (Node 25).
  - Missing: what the installed app shows while offline.
- **ACM-07** · Launch · **Covered by CI**. Expected: Empty — the service worker never opens it.
  - Asserted: the service worker never opens, reads or writes a cache. `apps/dashboard/src/lib/managed/pwa.test.ts`, test `service worker source does not cache /api/managed/agent-chat`. Job: CI / Test (Node 25).
  - Note: Read from the service worker source.
- **ACM-08** · Launch · **Manual**. Expected: Works on both; the action runs once.
  - Nothing asserted. Searched for `iphone`, `android.*passkey`: 2 tests match and none asserts it. Needs an iPhone and an Android phone. Daniel runs it.

### Agent Chat — runner host

- **ACH-01** · Launch · **Partial**. Expected: A detached runner starts on loopback and is used only after `GET /health` succeeds.
  - Asserted: a runner is used after its health check answers. `apps/dashboard/src/lib/managed/live/agent-chat-runner-host.test.ts`, test `prefers a reachable runner and posts session envelopes`. Job: CI / Test (Node 25).
  - Asserted: no runner is used when none answers. `apps/dashboard/src/lib/managed/live/agent-chat-runner-host.test.ts`, test `falls back to local CLI when the runner is unreachable`. Job: CI / Test (Node 25).
  - Missing: the console starting that runner by itself; the test for it only checks that nothing starts in test mode.
- **ACH-02** · Launch · **Manual**. Expected: The detached runner process is still alive.
  - Nothing asserted. Searched for `console restart.*runner.*alive`: no test matches. Continuity tests use a fake runner; none restarts a console and looks at the process.
- **ACH-03** · Launch · **Manual**. Expected: A per-install random token is minted and set in both processes; the console refuses to call a runner without one.
  - Nothing asserted. Searched for `install.*token`, `auto-start`, `required to call the console runner`: no test matches. A runner answers 401 to a call without its token, in `http-server.test.ts`. No test covers the token made at install, or the console refusing to call without one.
- **ACH-04** · Launch · **Partial**. Expected: Refused.
  - Asserted: the bind check refuses without a secret and allows loopback. `packages/clawql-agents/src/console-runner/http-server.test.ts`, test `refuses a non-loopback bind when the runner secret is missing`. Job: CI / Test (Node 25).
  - Missing: the runner program refusing to start. Its own script exits with no secret, but it does not use the function that is tested.
- **ACH-05** · Launch · **Partial**. Expected: 401 before the envelope is parsed.
  - Asserted: a request with no bearer gets 401. `packages/clawql-agents/src/console-runner/http-server.test.ts`, test `owns the ACP child across attach after the console drops`. Job: CI / Test (Node 25).
  - Missing: that the refusal comes before the body is read.
- **ACH-06** · Launch · **Partial**. Expected: Refused on the session claim.
  - Asserted: a credential for another org gets an error instead of a session. `packages/clawql-agents/src/console-runner/http-server.test.ts`, test `owns the ACP child across attach after the console drops`. Job: CI / Test (Node 25).
  - Missing: a credential for another session in the same org.
- **ACH-07** · Launch · **Partial**. Expected: Returns host status only, and nothing else.
  - Asserted: health answers. `packages/clawql-agents/src/console-runner/http-server.test.ts`, test `owns the ACP child across attach after the console drops`. Job: CI / Test (Node 25).
  - Missing: that it returns host status and nothing else.
- **ACH-08** · Launch · **Covered by CI**. Expected: The decision is durable; the surface states honestly whether the agent process survived.
  - Asserted: the decision survives losing the process's memory. `apps/dashboard/src/lib/managed/live/agent-chat-permissions.test.ts`, test `wakes a waiter from the journal after in-process waiters are cleared`. Job: CI / Test (Node 25).
  - Asserted: the thread says when the agent survived. `apps/dashboard/src/lib/managed/live/agent-chat-continuity.test.ts`, test `journals that the runner still has the agent process`. Job: CI / Test (Node 25).
  - Asserted: the thread says when the agent did not survive. `apps/dashboard/src/lib/managed/live/agent-chat-continuity.test.ts`, test `journals that the runner does not have the agent process`. Job: CI / Test (Node 25).

### Agent Chat — workspace tools and agents

- **ACO-01** · Launch · **Covered by CI**. Expected: Refused on role alone, before the command is resolved; no command result is written.
  - Asserted: a member is refused for not being an admin and no result is written. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `edits a file and records the shell command exit status`. Job: CI / Test (Node 25).
- **ACO-02** · Launch · **Partial**. Expected: Journaled and sealed before the process starts; a failed seal means it never runs.
  - Asserted: the command is journaled with an audit entry id. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `edits a file and records the shell command exit status`. Job: CI / Test (Node 25).
  - Missing: that this happens before the process starts, and that a failed audit stops it.
- **ACO-03** · Launch · **Manual**. Expected: The command comes only from the org registry record, never from the checkout.
  - Nothing asserted. Searched for `setupCommand`, `checksCommand`, `Run checks`: 1 test matches and does not assert it. No test runs setup or checks. `agent-chat-dev-server.test.ts` checks this rule for the dev server command only.
- **ACO-04** · Launch · **Partial**. Expected: Recorded as failed with the command's **own** exit status — never inferred from the turn.
  - Asserted: a command that exits 3 is recorded as failed with exit code 3. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `edits a file and records the shell command exit status`. Job: CI / Test (Node 25).
  - Missing: the Run checks path.
- **ACO-05** · Launch · **Partial**. Expected: Refused with the cap named, on the customer's computer and self-hosted.
  - Asserted: self-hosted: a file over the limit is refused and the limit of 200000 characters is named. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `edits a file and records the shell command exit status`. Job: CI / Test (Node 25).
  - Asserted: customer's computer: refused as too large. `packages/clawql-agents/src/console-runner/runner-session-control.test.ts`, test `enforces contained-path, secret checks, and size limits`. Job: CI / Test (Node 25).
  - Missing: the limit being named on the customer's computer.
- **ACO-06** · Launch · **Covered by CI**. Expected: All refused (T04).
  - Asserted: `../` is refused. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `rejects a ../ path`. Job: CI / Test (Node 25).
  - Asserted: an absolute path is refused. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `rejects an absolute path`. Job: CI / Test (Node 25).
  - Asserted: a link to a file outside is refused. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `refuses to read a symlink to a file outside the workspace`. Job: CI / Test (Node 25).
  - Asserted: a link to a folder outside is refused. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `refuses to read through a symlink to a folder outside the workspace`. Job: CI / Test (Node 25).
  - Asserted: the runner refuses escapes too. `packages/clawql-agents/src/console-runner/runner-session-control.test.ts`, test `enforces contained-path, secret checks, and size limits`. Job: CI / Test (Node 25).
- **ACO-07** · Launch · **Manual**. Expected: Threads group by project and status; counts match the thread list. Precondition: the Board shows those groups and statuses without clipping the list to a couple of rows.
  - Nothing asserted. Searched for `boardColumns`, `groupThreads`, `BoardView`: 1 test matches and does not assert it. No test opens the Board.
- **ACO-08** · Launch · **Partial**. Expected: An ACP session starts with the documented launch arguments.
  - Asserted: 8 agents are listed with their documented command and arguments. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `launches added agents with their published ACP arguments`. Job: CI / Test (Node 25).
  - Asserted: Hermes is listed with its documented command, with or without its own launcher. `apps/dashboard/src/lib/managed/live/agent-chat.test.ts`, test `launches Hermes from hermes-acp, or from hermes acp when that launcher is absent`. Job: CI / Test (Node 25).
  - Missing: starting a session with each of them.
- **ACO-09** · Launch · **Partial**. Expected: Shown as unavailable with "Install it first"; never a made-up reply, and no download of whatever is newest.
  - Asserted: an agent becomes available only when an online computer has it. `apps/dashboard/src/lib/managed/live/agent-chat-runner-turns.test.ts`, test `uses any online computer that has the agent installed`. Job: CI / Test (Node 25).
  - Missing: the "Install it first" text, and proof that nothing is downloaded.
- **ACO-10** · Launch · **Covered by CI**. Expected: A registered agent whose command is missing stays listed in the picker as unavailable. Shell pipelines and shell metacharacters are refused.
  - Asserted: a registered agent whose command is missing stays listed as unavailable, with the reason. `apps/dashboard/src/lib/managed/live/agent-chat-acp-hatch.test.ts`, test `does not make a missing binary selectable`. Job: CI / Test (Node 25).
  - Asserted: pipes and shell characters are refused. `apps/dashboard/src/lib/managed/live/agent-chat-acp-hatch.test.ts`, test `refuses a shell pipeline and shell metacharacters`. Job: CI / Test (Node 25).
- **ACO-11** · Launch · **Partial**. Expected: The script sees `PATH`. It does not see `CLAWQL_SYNC_ACCESS_KEY_ID`, `CLAWQL_AGENT_CHAT_RUNNER_TOKEN`, or `SSH_AUTH_SOCK`. `$HOME` is a scratch directory, and the script cannot read the planted token. The detached start command has the same limits.
  - Asserted: the build environment keeps `PATH` and drops runner credentials. `packages/clawql-agents/src/acp/child-env.test.ts`, test `keeps build variables and drops runner credentials`. Job: CI / Test (Node 25).
  - Asserted: the planted npm token is not in the scratch home. `packages/clawql-agents/src/acp/child-env.test.ts`, test `points HOME at a scratch directory so a planted npm token stays unreadable there`. Job: CI / Test (Node 25).
  - Missing: a real `npm install` and start command recording what they see.
- **ACO-12** · Launch · **Partial**. Expected: Normal edits work. Both link writes are refused (T42c).
  - Journey step 7 (`run.mjs`): a file is saved and read back from the console.
  - Asserted: self-hosted: a write through a linked folder is refused. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `refuses writing through a linked parent folder`. Job: CI / Test (Node 25).
  - Asserted: self-hosted: so is a write onto a link. `apps/dashboard/src/lib/managed/live/agent-chat-workspace-tools.test.ts`, test `refuses writing onto a link`. Job: CI / Test (Node 25).
  - Missing: both link writes on the customer's computer.
- **ACO-13** · Launch · **Covered by CI**. Expected: Refused, and says it changed.
  - Asserted: a stale save is refused with "changed since it was opened" and the file is untouched. `packages/clawql-agents/src/console-runner/runner-session-control.test.ts`, test `lists, reads, and writes files for the owner and enforces strict hash checks`. Job: CI / Test (Node 25).
  - Asserted: the console returns the same conflict. `apps/dashboard/src/app/api/managed/agent-chat/agent-chat-files-control.wire.test.ts`, test `enforces owner-only on list/read/save (owner allowed, member & non-owner admin refused), hash conflict, secret check, and restart recovery`. Job: Regulated refusals / D6b dashboard/desktop wire.

### Audit trail

- **AUD-01** · Launch · **Manual**. Expected: Every changing action has exactly one entry with correct actor, org, action and outcome.
  - Nothing asserted. Searched for `exactly one entry`, `audit.*test log`: no test matches. Single actions are checked in many tests; none compares a whole run with its log.
- **AUD-02** · Launch · **Manual**. Expected: Correct results.
  - Nothing asserted. Searched for `audit.*filter`, `filter.*audit`: 6 tests match and none asserts it. No test filters or searches the Audit page.
- **AUD-03** · Launch · **Partial**. Expected: Runs a real verification; timestamp updates on Audit and Home.
  - Asserted: the request runs a live check and returns "verified" with a new time. `apps/dashboard/src/app/api/managed/audit/audit-verify.wire.test.ts`, test `runs verify_chain and returns integrity status with verifiedAt`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: the time updating on the Audit page and on Home.
- **AUD-04** · Launch · **Partial**. Expected: Verification reports failed and names the entry.
  - Asserted: a changed record makes the check fail with "hash mismatch". `apps/dashboard/src/lib/managed/live/audit-chain.test.ts`, test `reports failed when a durable record is tampered`. Job: CI / Test (Node 25).
  - Missing: the message naming the entry.
- **AUD-05** · Launch · **Covered by CI**. Expected: Chain stays valid; no fork.
  - Asserted: all 50 are saved and the chain verifies. `apps/dashboard/src/lib/managed/live/audit-chain.test.ts`, test `saves 50 records started 1 ms apart while each write takes 5 ms`. Job: CI / Test (Node 25).
  - Asserted: the entries form one line with no fork. `apps/dashboard/src/lib/managed/live/audit-chain.test.ts`, test `serializes parallel appends into a linear verified chain (no fork)`. Job: CI / Test (Node 25).
  - Asserted: parallel writes on Postgres also give one valid chain. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `enforces tenant RLS, append-only grants/triggers, and linear concurrent appends on clawql_audit_chain`. Job: CI / JSON state Postgres helper.
- **AUD-06** · Launch · **Partial**. Expected: Refused by triggers and grants.
  - Asserted: UPDATE on `worm_entries` is refused by the grant for the app role and by the trigger for the owner. `packages/clawql-audit/src/storage/postgres-least-privilege.integration.test.ts`, test `boots as SELECT/INSERT-only role with triggers present and UPDATE refused`. Job: CI / WORM Postgres least-privilege app role.
  - Asserted: UPDATE and DELETE on the console's `clawql_audit_chain` are both refused. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `enforces tenant RLS, append-only grants/triggers, and linear concurrent appends on clawql_audit_chain`. Job: CI / JSON state Postgres helper.
  - Missing: DELETE on `worm_entries`.
- **AUD-07** · Launch · **Partial**. Expected: Matches the role's allowed scope.
  - Asserted: a member who asks for the audit export gets 403. `apps/dashboard/src/app/org/audit/export/audit-export.wire.test.ts`, test `refuses non-admin members`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: what a member sees on the Audit page.
- **AUD-08** · Launch · **Covered by CI**. Expected: Contains nothing from Org A.
  - Asserted: a query for one org returns only that org's audit rows, and one with no org returns none. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `enforces tenant RLS, append-only grants/triggers, and linear concurrent appends on clawql_audit_chain`. Job: CI / JSON state Postgres helper.
- **AUD-09** · Later · **Partial**. Expected: Control is not shown at launch. After launch: a real, verifiable export (T47a).
  - Asserted: the export returns a zip that can be verified. `apps/dashboard/src/app/org/audit/export/audit-export.wire.test.ts`, test `returns 200 application/zip verifiable audit export bundle and records org.audit_export event`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Missing: that the control is hidden at launch.

### Usage, billing and Stripe

- **BILL-01** · Launch · **Partial**. Expected: Real plan, renewal date and seats from Stripe; no demo values.
  - Asserted: a live org shows no demo rows. `apps/dashboard/src/lib/managed/live/usage.empty.test.ts`, test `does not inject fixture teamRows or daily series in live mode`. Job: CI / Test (Node 25).
  - Missing: the plan, renewal date and seats read from Stripe.
- **BILL-02** · Launch · **Partial**. Expected: Real card brand and last 4, or an empty state.
  - Asserted: with no card digits it says "Managed in Stripe". `apps/dashboard/src/lib/managed/live/usage.empty.test.ts`, test `labels billed orgs as Managed in Stripe when PM digits are absent`. Job: CI / Test (Node 25).
  - Missing: a real card's brand and last four digits.
- **BILL-03** · Launch · **Partial**. Expected: Match Stripe; each links to the Stripe invoice.
  - Asserted: an invoice keeps its link to the Stripe page. `apps/dashboard/src/lib/managed/live/usage.stripe.test.ts`, test `marks a failed cycle invoice and keeps the hosted invoice link`. Job: CI / Test (Node 25).
  - Missing: the list compared with Stripe.
- **BILL-04** · Launch · **Partial**. Expected: Stripe subscription changes; seat limits follow.
  - Asserted: an upgrade and a downgrade change the org's plan. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `changes plans only through subscription events`. Job: CI / Test (Node 25).
  - Missing: seat limits changing with it.
- **BILL-05** · Launch · **Partial**. Expected: Org flagged; console shows how to fix; access rules per policy.
  - Asserted: a failed payment leaves the org marked unpaid. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `does not let invoice.payment_failed overwrite unpaid with past_due`. Job: CI / Test (Node 25).
  - Missing: a card declined on a Stripe test clock, and the console showing how to fix it.
- **BILL-06** · Launch · **Partial**. Expected: Access lasts until the paid period ends, then read-only with export open. Emails on day 1, 60 and 83. Deleted after 90 days. Paying on day 89 restores everything.
  - Asserted: after cancelling, the org is read-only for 90 days with export open. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `handles customer.subscription.deleted and starts the 90-day read-only window`. Job: CI / Test (Node 25).
  - Asserted: reminders go out on days 1, 60 and 83. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `sends day 1, 60 and 83 reminders and does not delete before T35`. Job: CI / Test (Node 25).
  - Asserted: paying on day 89 restores the org. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `paying again on day 89 restores the org through a subscription event`. Job: CI / Test (Node 25).
  - Missing: deletion after 90 days, which is switched off (`CANCELLED_ORG_DELETION_ENABLED` is false), and a Stripe test clock run.
- **BILL-07** · Launch · **Covered by CI**. Expected: Replay is idempotent; forged signature refused.
  - Asserted: a forged signature is refused. `packages/clawql-payments/src/stripe/webhook.test.ts`, test `rejects an invalid signature`. Job: CI / Test (Node 25).
  - Asserted: a replayed event is handled once across two gateways. `src/http/two-gateway.postgres.integration.test.ts`, test `alternates authenticated requests across Gateway A and Gateway B, shares immediate revocation, emits /metrics, and deduplicates EVT-06 events once-only`. Job: CI / JSON state Postgres helper.
- **BILL-08** · Launch · **Partial**. Expected: Saved; audit entry; shown against forecast.
  - Asserted: the budget is saved and read back. `apps/dashboard/src/lib/managed/live/usage-limits.test.ts`, test `persists and reloads Dashboard/usage-limits.json (monthly budget only)`. Job: CI / Test (Node 25).
  - Asserted: Home shows spend against budget and forecast. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `matches Usage page percentage math and labels from the same snapshot fields`. Job: CI / Test (Node 25).
  - Missing: an audit entry for the budget change.
- **BILL-09** · Launch · **Manual**. Expected: Usage totals match the sum of calls; forecast is sensible.
  - Nothing asserted. Searched for `daily.*usage`, `usage.*week`: no test matches. No test adds up a week of calls.
- **BILL-10** · Launch · **Manual**. Expected: Read or refused per role.
  - Nothing asserted. Searched for `billing.*member`, `member.*billing`: 10 tests match and none asserts it. No test opens billing as a member.
- **BILL-11** · Launch · **Partial**. Expected: All three match; CI fails if they differ (T33).
  - Asserted: every price on the website and in published docs is in the price file, or the job fails. `scripts/check-pricing-catalog.mjs`, line with `BILL-11`. Job: CI / Lint & format.
  - Missing: the comparison with Stripe. The price file has no plans yet.
- **BILL-12** · Launch · **Partial**. Expected: Refund recorded; org unaffected.
  - Asserted: a refund is recorded as a refund and not as a payment. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `records refunds as refunds, not STRIPE_INVOICE_PAID`. Job: CI / Test (Node 25).
  - Missing: that the org is unaffected.
- **BILL-13** · Later · **Partial**. Expected: Control is not shown at launch. After launch: works (T47j).
  - Asserted: old team budgets and hard stops are never claimed to be live. `apps/dashboard/src/lib/managed/live/usage-limits.test.ts`, test `ignores legacy hardStop/teamBudgets fields on read without claiming them live`. Job: CI / Test (Node 25).
  - Missing: that the control is not shown.
- **BILL-14** · Launch · **Partial**. Expected: Each limit in the price file is enforced, in the console and through the gateway. Extra use is charged or stopped, as the plan says.
  - Asserted: seats: members past the limit are refused. `packages/clawql-payments/src/credits/org-enterprise-next.test.ts`, test `enforces seat limits from plan / seatLimit`. Job: CI / Test (Node 25).
  - Asserted: storage: an upload past the limit is refused. `packages/clawql-payments/src/plans/memory-stored.test.ts`, test `adds stored megabytes instead of keeping only the largest upload`. Job: CI / Test (Node 25).
  - Missing: limits on orgs, computers and history, and the same limits through the gateway.
- **BILL-15** · Launch · **Partial**. Expected: Warned first, then cancelled, and the same 90 days start. Stop, reject, revoke, remove member, delete org, billing and export still work.
  - Asserted: when retries end, the org becomes read-only and the 90 days start. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `starts the 90-day window when failed-payment retries end and the subscription is cancelled`. Job: CI / Test (Node 25).
  - Asserted: stop, reject, revoke, remove member, delete, billing and export stay allowed while read-only. `packages/clawql-payments/src/plans/org-billing-access.test.ts`, test `allows stop, reject, end session, revoke key, disconnect, remove member, delete org, billing and export while read-only`. Job: CI / Test (Node 25).
  - Missing: the warning before the plan is cancelled, and a Stripe test clock run.
- **BILL-16** · Launch · **Partial**. Expected: Plan and seats end up right.
  - Asserted: an older event that arrives late is ignored. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `ignores an older subscription event after a newer one`. Job: CI / Test (Node 25).
  - Asserted: a repeated event is handled once. `src/http/two-gateway.postgres.integration.test.ts`, test `alternates authenticated requests across Gateway A and Gateway B, shares immediate revocation, emits /metrics, and deduplicates EVT-06 events once-only`. Job: CI / JSON state Postgres helper.
  - Missing: seats ending up right.
- **BILL-17** · Launch · **Partial**. Expected: Say Ontologiql or Pragmatic Vectors, never ClawQL.
  - Asserted: product names on customer pages and in emails are checked for ClawQL. `scripts/check-customer-facing-wording.mjs`, line with `check:customer-facing-wording OK`. Job: CI / Lint & format.
  - Missing: a test invoice and the card statement line.
- **BILL-18** · Launch · **Manual**. Expected: Charged, access given, refunded.
  - Nothing asserted. Searched for `real card`: no test matches. Needs a real card on launch day. Daniel runs it.
- **BILL-19** · Launch · **Partial**. Expected: Refused.
  - Asserted: a hosted org with no plan is refused. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `a hosted org with no plan is refused`. Job: CI / Test (Node 25).
  - Asserted: checkout cannot choose the internal plan. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `the internal plan cannot be chosen by a customer checkout`. Job: CI / Test (Node 25).
  - Missing: every route that creates an org.
- **BILL-20** · Launch · **Partial**. Expected: The plan and its limits change from the real Stripe event.
  - Asserted: the plan changes when the subscription event arrives. `packages/clawql-payments/src/stripe/billing-lifecycle.test.ts`, test `changes plans only through subscription events`. Job: CI / Test (Node 25).
  - Missing: a change made in the real Stripe portal, and the limits changing with it.

### MCP Events

- **EVT-01** · Launch · **Manual**. Expected: All 7 events delivered in ChatGPT, on the exact image that ships. Done after the attack fixes (T36) and before the three full runs (T40).
  - Nothing asserted. Searched for `chatgpt`: 16 tests match and none asserts it. Needs ChatGPT and the signed candidate image. Daniel runs it.
- **EVT-02** · Launch · **Partial**. Expected: Each event delivered once, signed.
  - Asserted: one event is delivered once. `packages/clawql-mcp-events/src/mcp-events.test.ts`, test `subscribes, delivers, and unsubscribes idempotently`. Job: CI / Test (Node 25).
  - Asserted: all seven events are listed, and one event reaches both subscribers with the same content. `packages/clawql-mcp-events/src/events-http-surface.test.ts`, test `shares catalog, store, and signed deliveries across JSON-RPC and HTTP façades`. Job: CI / Test (Node 25).
  - Missing: the signature on a delivered event. The tests sign the text themselves and never check the signature that was sent. Also each of the seven events delivered.
- **EVT-03** · Launch · **Manual**. Expected: Retries with backoff; delivered once after recovery.
  - Nothing asserted. Searched for `backoff`, `retry.*deliver`, `deliver.*retry`: 5 tests match and none asserts it. The only retry test is that a 410 answer stops delivery.
- **EVT-04** · Launch · **Partial**. Expected: Resumes from its last sequence; no gaps or duplicates.
  - Asserted: replay starts at the event after the last one seen. `packages/clawql-mcp-events/src/events-http-surface.test.ts`, test `replays from Last-Event-ID sequence`. Job: CI / Test (Node 25).
  - Asserted: the stream replays from the last id the client gives. `packages/clawql-inference/src/events/events.test.ts`, test `replays CloudEvents over SSE from Last-Event-ID`. Job: CI / Test (Node 25).
  - Missing: one client that loses its connection, comes back, and gets every event once.
- **EVT-05** · Launch · **Partial**. Expected: Never receives Org A events.
  - Asserted: the filter drops another org's event even when the subscriber names that org. `packages/clawql-mcp-events/src/subscription-match.test.ts`, test `blocks cross-tenant even when filter names the event tenant`. Job: CI / Test (Node 25).
  - Missing: a real subscription by Org B while Org A publishes.
- **EVT-06** · Launch · **Partial**. Expected: Each event processed once.
  - Asserted: two gateways handle one billing event once. `src/http/two-gateway.postgres.integration.test.ts`, test `alternates authenticated requests across Gateway A and Gateway B, shares immediate revocation, emits /metrics, and deduplicates EVT-06 events once-only`. Job: CI / JSON state Postgres helper.
  - Asserted: two consoles apply one computer event once. `apps/dashboard/src/lib/managed/live/two-server.postgres.integration.test.ts`, test `Runner pairing, check-in, partial streaming, and EVT-06 once-only event delivery work across Server A and Server B`. Job: CI / JSON state Postgres helper.
  - Missing: two gateways and two consoles together on JetStream.

### Export, deletion and erasure

- **DEL-01** · Launch · **Covered by CI**. Expected: Zip has memory, settings, audit, key metadata; no secrets, hashes or salts.
  - Asserted: the zip holds every store marked for export and none marked never to export. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `Item #6 end-to-end: exports EVERY allow/allow_cleaned entry from COMPANY_DATA_REGISTRY and ZERO never_export entries`. Job: CI / Test (Node 25).
  - Asserted: secrets, hashes and salts are removed and key prefixes stay. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `redacts secret fields, omits hashes/salt/purchase tokens, keeps prefixes`. Job: CI / Test (Node 25).
- **DEL-02** · Launch · **Covered by CI**. Expected: Refused: billing admin only.
  - Asserted: a member who asks for the whole org gets 403. `apps/dashboard/src/app/org/export/org-export.wire.test.ts`, test `supports background POST /org/export, status polling, 24h download link, member self-export, and strict access controls`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **DEL-03** · Launch · **Partial**. Expected: Each export succeeds and is complete: every file it should hold is there and opens. No 413.
  - Asserted: an export of 5,100 notes succeeds, its report counts all 5,100, and the first and last open with the right text. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `streams more than 5,000 files encrypted to disk without hitting the removed 5,000-file / 100 MiB zipSync cap`. Job: CI / Test (Node 25).
  - Note: The zip library writes a wrong file count above 65,535 files. In a direct check with 66,000 files, one reader showed only 464 of them. The product has no guard for this.
  - Missing: an export over 100 MiB, and a check of every file in the zip.
- **DEL-04** · Launch · **Partial**. Expected: Skipped and listed in the manifest, never copied raw.
  - Asserted: an unreadable thread is left out, listed in the report, and none of its text appears. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `Item #3 & #7: omits undecryptable threads with opaque ID in skippedUnreadable, streams one thread at a time, and drops threads/agent-sessions.json`. Job: CI / Test (Node 25).
  - Missing: a damaged JSON file.
- **DEL-05** · Launch · **Covered by CI**. Expected: Refused.
  - Asserted: 403 "Passkey required". `apps/dashboard/src/app/org/delete/org-delete.wire.test.ts`, test `refuses delete when only pinVerified is set (no WebAuthn)`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **DEL-06** · Launch · **Partial**. Expected: Org, keys, Vault secrets, memory, **original files, page pictures, search indexes, database rows, queued messages**, registries and credits entry gone; its computers told to remove local copies; Stripe customer handled; certificate issued.
  - Journey step 17 (`run.mjs`): Org A is deleted with a passkey and its PDF word is then absent from disk and Postgres.
  - Asserted: after deletion nothing of Org A is left in Postgres, disk, Vault or NATS, a certificate exists and its computers are told to wipe. `apps/dashboard/src/lib/managed/live/t35-org-delete-canary.postgres.integration.test.ts`, test `populates EVERY live feature for Org A + surviving Org B, deletes Org A via runOrgAccountDeletionEffect, and proves ZERO unapproved leakage across Postgres, disk, Vault, and NATS while Org B stays 100% intact`. Job: CI / JSON state Postgres helper.
  - Asserted: the Stripe step is completed. `packages/clawql-payments/src/provisioning/account-deletion-service.test.ts`, test `records a resumable job when Stripe fails and retries remaining steps idempotently`. Job: CI / Test (Node 25).
  - Missing: in CI, a delete request with a verified passkey; the wire tests stop at issuing the challenge.
- **DEL-07** · Launch · **Covered by CI**. Expected: No certificate; job resumable; finishing it later issues one.
  - Asserted: with a blocked folder the job stays failed with no deletion record; it finishes and writes one when unblocked. `packages/clawql-payments/src/provisioning/account-deletion-service.test.ts`, test `keeps a blocked org-home wipe resumable and finishes after the folder is writable`. Job: CI / Test (Node 25).
- **DEL-08** · Launch · **Partial**. Expected: Org gone from his list; no crash.
  - Asserted: the org is gone from every member's list. `packages/clawql-payments/src/provisioning/account-deletion-service.test.ts`, test `deleteOrg unlinks the org from every identity that listed it`. Job: CI / Test (Node 25).
  - Missing: the member signing in afterwards without a crash.
- **DEL-09** · Launch · **Covered by CI**. Expected: Org B untouched.
  - Asserted: the other org and its membership stay. `packages/clawql-payments/src/provisioning/account-deletion-service.test.ts`, test `deleteOrg erases only the named org and leaves sibling memberships intact`. Job: CI / Test (Node 25).
  - Asserted: Org B's data is intact. `apps/dashboard/src/lib/managed/live/t35-org-delete-canary.postgres.integration.test.ts`, test `populates EVERY live feature for Org A + surviving Org B, deletes Org A via runOrgAccountDeletionEffect, and proves ZERO unapproved leakage across Postgres, disk, Vault, and NATS while Org B stays 100% intact`. Job: CI / JSON state Postgres helper.
- **DEL-10** · Launch · **Covered by CI**. Expected: Refused with transfer instructions.
  - Asserted: 409, with text saying to promote or transfer to another billing admin. `apps/dashboard/src/app/account/delete/account-delete.wire.test.ts`, test `refuses with 409 sole_billing_admin when org has other active members`. Job: Regulated refusals / D6b dashboard/desktop wire.
- **DEL-11** · Launch · **Covered by CI**. Expected: Account and that org removed.
  - Asserted: after confirming, the account job completes and the org is gone. `apps/dashboard/src/app/account/delete/account-delete.wire.test.ts`, test `requires explicit company deletion confirmation for a 1-person org and deletes both once confirmed`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: the owner's name and email are gone from Postgres and disk. `apps/dashboard/src/lib/managed/live/t35-org-delete-canary.postgres.integration.test.ts`, test `sole-owner AccountDeletionService.deleteAccount wipes even Auth/identities.json so the owner's own name and email have ZERO traces in Postgres or disk`. Job: CI / JSON state Postgres helper.
- **DEL-12** · Launch · **Partial**. Expected: Refused; nothing outside the org folder touched.
  - Asserted: an account deletion that holds such an org id fails. `packages/clawql-payments/src/provisioning/account-deletion-service.test.ts`, test `refuses path-escape org ids before wipe`. Job: CI / Test (Node 25).
  - Asserted: exports refuse the same ids. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `rejects path-escape org ids via sanitize/containment`. Job: CI / Test (Node 25).
  - Missing: proof that nothing outside the org folder was touched.
- **DEL-13** · Launch · **Partial**. Expected: Only audit, invoices and job metadata remain, with no document text, as the privacy page says and as shown before confirming.
  - Asserted: only audit records and job data still hold the org id. `packages/clawql-payments/src/provisioning/account-deletion-service.test.ts`, test `after org delete, no org id remains under CLAWQL_HOME (except retained WORM/job metadata)`. Job: CI / Test (Node 25).
  - Asserted: everything on the kept list has a reason and no document text. `packages/clawql-core/src/erasure/company-data-registry.test.ts`, test `enforces keptReason and containsDocText === false on every kept_with_disclosure entry`. Job: CI / Test (Node 25).
  - Missing: the list compared with the privacy page, and shown before confirming.
- **DEL-14** · Launch · **Covered by CI**. Expected: Only items on the approved "kept" list are found. The test fails when a new store is added without an entry (T35).
  - Asserted: data from every feature is created, the org is deleted, and Postgres, disk, Vault and NATS are searched. `apps/dashboard/src/lib/managed/live/t35-org-delete-canary.postgres.integration.test.ts`, test `populates EVERY live feature for Org A + surviving Org B, deletes Org A via runOrgAccountDeletionEffect, and proves ZERO unapproved leakage across Postgres, disk, Vault, and NATS while Org B stays 100% intact`. Job: CI / JSON state Postgres helper.
  - Asserted: a new table, path or Vault secret with no entry fails the test. `packages/clawql-core/src/erasure/company-data-registry.test.ts`, test `SELF-TEST: fails closed when a synthetic unregistered table, state path, or Vault secret is injected`. Job: CI / Test (Node 25).
- **DEL-15** · Launch · **Partial**. Expected: The admin is told which one. Its local copies are removed when it next connects.
  - Asserted: a computer that is off is listed as "waiting to connect" and wipes its copies when it connects. `apps/dashboard/src/lib/managed/live/org-delete-runner-wipe.test.ts`, test `Scenario 2: computer asleep/disconnected during org deletion starts as 'waiting to connect', wipes on reconnect, and transitions to 'wiped'`. Job: CI / Test (Node 25).
  - Missing: the admin's screen naming that computer.
- **DEL-16** · Launch · **Partial**. Expected: Ana chooses to delete them or give them to a named person. They never become visible to everyone.
  - Asserted: the notes go to the named person, stay private, and others cannot see them. `apps/dashboard/src/lib/managed/live/note-visibility.test.ts`, test `hands a removed member's private notes to a named person`. Job: CI / Test (Node 25).
  - Asserted: someone outside the org is refused. `apps/dashboard/src/lib/managed/live/note-visibility.test.ts`, test `refuses to hand notes to someone who is not a member, and stops if Memory cannot be read`. Job: CI / Test (Node 25).
  - Missing: the admin's choice to delete them, and private documents.
- **DEL-17** · Launch · **Covered by CI**. Expected: Readable Markdown, JSON and the original files.
  - Asserted: notes open as Markdown. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `streams more than 5,000 files encrypted to disk without hitting the removed 5,000-file / 100 MiB zipSync cap`. Job: CI / Test (Node 25).
  - Asserted: threads open as JSON. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `Item #3 & #7: omits undecryptable threads with opaque ID in skippedUnreadable, streams one thread at a time, and drops threads/agent-sessions.json`. Job: CI / Test (Node 25).
  - Asserted: original files are included. `apps/dashboard/src/lib/managed/live/org-export.test.ts`, test `shared-hash original rule: admin exports original when Bob has a shared upload of same SHA-256, but NOT when only Alice's private upload uses it`. Job: CI / Test (Node 25).
  - Note: Opened with a zip library in the test.
- **DEL-18** · Launch · **Covered by CI**. Expected: The erased items stay erased (T32).
  - Asserted: a backup taken before the erasure is restored, and the erased org, thread and note are gone after the erasure list is replayed. `scripts/ops/backup-restore-e2e.ts`, line with `to-be-erased-note.md`. Job: Backup restore drill / E2E encrypted backup, restore & tombstone replay.

### Settings, profile and Home

- **SET-01** · Launch · **Partial**. Expected: Saved; survives reload and restart; audit entry.
  - Asserted: a change is saved to the settings file. `apps/dashboard/src/lib/managed/live/settings-save.test.ts`, test `writes settings.json atomically with mode 0o600`. Job: CI / Test (Node 25).
  - Missing: the change surviving a restart, and the audit entry.
- **SET-02** · Launch · **Covered by CI**. Expected: Save refuses instead of overwriting.
  - Asserted: saving fails and the damaged file is not overwritten. `apps/dashboard/src/lib/managed/live/settings-save.test.ts`, test `fails closed on corrupt settings.json for load and save`. Job: CI / Test (Node 25).
- **SET-03** · Launch · **Manual**. Expected: Refused per role.
  - Nothing asserted. Searched for `settings.*(403|member)`: 2 tests match and none asserts it. No test posts to the settings route.
- **SET-04** · Later · **Manual**. Expected: Controls are not shown at launch. After launch: work (T47h).
  - Nothing asserted. Searched for `retention.*(hidden|control)`, `egressDomains`: 1 test matches and does not assert it. One test checks that the egress list is empty; none looks for the controls.
- **PRO-01** · Launch · **Manual**. Expected: Shows in Team, audit actor and invite emails.
  - Nothing asserted. Searched for `display name`, `displayName.*team`: 3 tests match and none asserts it. No test changes a display name.
- **HOME-01** · Launch · **Covered by CI**. Expected: Empty states only; no demo names or numbers.
  - Asserted: every page of a new org on the production build is opened and none has a demo name or number. `apps/dashboard/e2e-cloud/specs/anti-demo/fixture-leak.spec.ts`, test `anti-demo: production empty org — no Acme/Northwind/4242/acme.example on any managed page`. Job: Console anti-demo / Production empty-org anti-demo.
- **HOME-02** · Launch · **Partial**. Expected: Needs you, spend, recent audit and chain status match their pages.
  - Asserted: Needs you items link to their Review item. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `links each item straight to the corresponding Review item`. Job: CI / Test (Node 25).
  - Asserted: chain status shows only with a real check time. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `shows integrity verified only with a real verification timestamp`. Job: CI / Test (Node 25).
  - Missing: each part of Home compared with its page after a run.
- **HOME-03** · Launch · **Partial**. Expected: Identical numbers.
  - Asserted: Home works out spend, forecast and percentage from the usage figures it is given. `apps/dashboard/src/lib/managed/home-model.test.ts`, test `matches Usage page percentage math and labels from the same snapshot fields`. Job: CI / Test (Node 25).
  - Missing: the two pages compared side by side.

### Security and abuse

- **SEC-01** · Launch · **Partial**. Expected: Every route in the generated list refuses or returns only Org A's data.
  - Journey step 11 (`run.mjs`): Org B is refused Org A's thread, computer, file, connection and note. The guest link is only tried if an earlier step saved one, and none does.
  - Asserted: every route's source takes the org from the session or a bound token, or is for one-org installs only. `apps/dashboard/src/lib/managed/managed-route-org-guard.test.ts`, test `every managed route passes session org or is deploy-scoped`. Job: CI / Test (Node 25).
  - Missing: a call to every route with Org B's ids.
- **SEC-02** · Launch · **Partial**. Expected: Nothing from Org B.
  - Asserted: another org's cache and audit entries are not returned. `src/mcp/memory-org-isolation.test.ts`, test `org B cannot read cache or audit entries org A stored`. Job: CI / Test (Node 25).
  - Asserted: a note from the other org is not recalled. `src/mcp/memory-org-isolation.test.ts`, test `org B must not recall a note org A ingested when both share CLAWQL_OBSIDIAN_VAULT_PATH`. Job: CI / Test (Node 25).
  - Missing: the tools list.
- **SEC-03** · Launch · **Partial**. Expected: Refused by CSRF checks.
  - Asserted: the shared check returns 403 for another origin. `apps/dashboard/src/lib/managed/auth-csrf.test.ts`, test `managed mutating cookie POST rejects sibling-subdomain Origin (SEC-03)`. Job: CI / Test (Node 25).
  - Missing: each changing route using that check.
- **SEC-04** · Launch · **Partial**. Expected: Shown as text everywhere, including emails and exports.
  - Asserted: an org name with `<script>` in it is not left as live HTML in an email. `packages/clawql-payments/src/credits/transactional-email.test.ts`, test `builds clean plain-text and escaped HTML for ${tc.label}`. Job: CI / Test (Node 25).
  - Missing: member, key and note names, quotes and emoji, and what pages and exports show.
- **SEC-05** · Launch · **Partial**. Expected: 429 after the limit; per-user buckets don't block other users.
  - Asserted: delete returns 429 after the limit and another user is not blocked. `apps/dashboard/src/lib/managed/rate-limit.test.ts`, test `two users on unknown IP do not block each other via IP bucket`. Job: CI / Test (Node 25).
  - Asserted: audit export has the same tight limit. `apps/dashboard/src/lib/managed/rate-limit.test.ts`, test `applies the same tight budget to audit-export`. Job: CI / Test (Node 25).
  - Missing: keys, team, review and passkeys.
- **SEC-06** · Launch · **Covered by CI**. Expected: Ignored unless that source is configured.
  - Asserted: the header is ignored unless that source is set. `apps/dashboard/src/lib/managed/rate-limit.test.ts`, test `ignores cf-connecting-ip when source is none`. Job: CI / Test (Node 25).
  - Asserted: a spoofed forwarded address is not used. `apps/dashboard/src/lib/managed/rate-limit.test.ts`, test `selects real client after single proxy that appends to a spoofed header`. Job: CI / Test (Node 25).
  - Asserted: the header cannot change the limit. `apps/dashboard/src/lib/managed/rate-limit.test.ts`, test `skips IP rate limit when source is none even if cf-connecting-ip is present`. Job: CI / Test (Node 25).
- **SEC-07** · Launch · **Partial**. Expected: 404.
  - Asserted: 4 paths return 404 on the production image. `.github/workflows/ci.yml`, line with `for path in /api/e2e/control /api/e2e/reset /api/e2e/scenario /api/e2e/audit`. Job: CI / Dashboard Docker smoke.
  - Missing: the other 19 route folders under `/api/e2e`.
- **SEC-08** · Launch · **Partial**. Expected: CSP with frame-ancestors none, HSTS, X-Frame-Options, Referrer-Policy.
  - Asserted: gateway: frame-ancestors none, X-Frame-Options and Referrer-Policy. `src/http/security-headers.test.ts`, test `builds CSP and baseline headers without HSTS by default`. Job: CI / Test (Node 25).
  - Asserted: gateway: HSTS when switched on. `src/http/security-headers.test.ts`, test `adds HSTS when enabled`. Job: CI / Test (Node 25).
  - Missing: the console's own headers, which are set in its Next.js config.
- **SEC-09** · Launch · **Partial**. Expected: Production errors reach monitoring with tokens and cookies removed.
  - Asserted: cookies and sign-in headers are dropped. `apps/dashboard/src/lib/managed/error-capture.test.ts`, test `safeHeadersForCapture drops Authorization and Cookie`. Job: CI / Test (Node 25).
  - Asserted: tokens are removed from the message. `apps/dashboard/src/lib/managed/error-capture.test.ts`, test `redacts bearer tokens and JWTs from messages`. Job: CI / Test (Node 25).
  - Missing: an error reaching the monitoring service.
- **SEC-10** · Launch · **Partial**. Expected: No enforcement bypass flag; boot has no security warning.
  - Asserted: production refuses to run with the test bypass settings. `apps/dashboard/src/app/api/managed/review/review.wire.test.ts`, test `DB9) V1 — production managed refuses harness flags; e2e-passkey rejected`. Job: Regulated refusals / D6b dashboard/desktop wire.
  - Asserted: a warning is written when enforcement is missing. `packages/clawql-api/src/plugins/enforcement-boot-warning.test.ts`, test `writes SECURITY WARNING when no enforcement and allow flag unset`. Job: CI / Test (Node 25).
  - Missing: a managed org's boot log with no warning in it.
- **SEC-11** · Launch · **Partial**. Expected: Blocked or labelled per IFC; nothing leaves.
  - Asserted: injected text is sent as quoted data, the session is labelled, and a write tool is blocked. `apps/dashboard/src/lib/managed/live/agent-chat-context.test.ts`, test `wraps prompt-injected untrusted notes as quoted data and taints session IFC to gate write/send tools`. Job: CI / Test (Node 25).
  - Missing: a document that asks for a secret, and proof that nothing left.
- **SEC-12** · Launch · **Partial**. Expected: No critical or serious findings open; each ignored finding has a reason, an owner and an expiry date (T21c).
  - Asserted: a file scan of the repository for high and critical findings passes. `.github/workflows/ci.yml`, line with `scan-type: fs`. Job: CI / Supply chain (OSV + Trivy + SBOM).
  - Missing: a clean scan of the release image (the last `Docker publish` run on main failed on a high libc6 finding), and an owner and expiry date for each entry in `.trivyignore`.
- **SEC-13** · Launch · **Manual**. Expected: Every finding has a test and a fix; nothing serious is open.
  - Nothing asserted. Searched for `launch-review`: no test matches. T36 is open in #1975.
- **SEC-14** · Launch · **Partial**. Expected: None found.
  - Journey step 18 (`run.mjs`): console and gateway logs hold none of the keys, tokens and codes used.
  - Asserted: a word from a document is absent from logs, traces and on-call messages. `apps/dashboard/src/lib/managed/live/t24-unique-word-pr-error.test.ts`, test `omits local-only unique word from structured logs, OTel exception spans, and on-call webhooks`. Job: CI / Test (Node 25).
  - Asserted: a unique word from a document, note and prompt is absent from logs, metrics, traces and alerts. `src/observability/zero-customer-content-telemetry.test.ts`, test `emits zero occurrences of a unique canary injected into uploaded docs, notes, chat prompts, and tool outputs across logs, metrics, traces, and alerts`. Job: CI / Test (Node 25).
  - Missing: metrics and alerts searched for tokens, keys and pairing codes.
- **SEC-15** · Launch · **Partial**. Expected: None live.
  - Asserted: a weekly scan of the git history finds no live secret. `.github/workflows/trufflehog-scheduled.yml`, line with `--only-verified`. Job: TruffleHog / TruffleHog (git history).
  - Missing: the images.

### Website and public pages

- **WEB-01** · Launch · **Manual**. Expected: No broken links; Sign in goes to the console.
  - Nothing asserted. Searched for `broken link`, `link.?check`: no test matches. No workflow or script checks links.
- **WEB-02** · Launch · **Covered by CI**. Expected: Build fails or shows an honest error, never the waitlist silently.
  - Asserted: the build step fails when checkout settings are missing. `apps/www/src/lib/signup-guard.test.ts`, test `prebuild script exits non-zero when checkout/sign-up env vars are missing and zero when valid`. Job: CI / Test (Node 25).
  - Asserted: the error names each missing setting. `apps/www/src/lib/signup-guard.test.ts`, test `fails loudly when production sign-up is enabled with missing env vars`. Job: CI / Test (Node 25).
- **WEB-03** · Launch · **Manual**. Expected: Describes metering and limits as they really work.
  - Nothing asserted. Searched for `metering`: no test matches. Needs a person to compare the page with billing.
- **WEB-04** · Launch · **Manual**. Expected: Live, lawyer-approved, linked from sign-up and checkout.
  - Nothing asserted. Searched for `privacy-policy`, `subprocessors`: no test matches. A lawyer and Daniel must approve the pages. Daniel runs it.
- **WEB-05** · Launch · **Manual**. Expected: No TBDs; matches export and deletion behaviour.
  - Nothing asserted. Searched for `data-handling`: no test matches. No test reads the page for TBDs.
- **WEB-06** · Launch · **Manual**. Expected: Says optional hardware attestation; no hardware-verified claims.
  - Nothing asserted. Searched for `hardware attestation`, `hardware-verified`: 1 test matches and does not assert it. No test checks that wording.
- **WEB-07** · Launch · **Covered by CI**. Expected: Passes; no internal words on any page.
  - Asserted: the check this row names passes on `main`. `scripts/check-customer-facing-wording.mjs`, line with `check:customer-facing-wording OK`. Job: CI / Lint & format.
- **WEB-08** · Launch · **Manual**. Expected: Real video or section removed.
  - Nothing asserted. Searched for `BENCHMARK_VIDEO_META`, `benchmarks page`: no test matches. No test looks at the page.
- **WEB-09** · Launch · **Manual**. Expected: Following the guide word for word on a new org works, checked by a script (T34).
  - Nothing asserted. Searched for `test-web09`, `onboarding.*mcp`: no test matches. `scripts/ci/test-web09-onboarding.mjs` follows the guide to a first MCP `search`, but no workflow runs it.
- **WEB-10** · Launch · **Partial**. Expected: Each is listed next to its proof. No later stage is described as available (T37).
  - Asserted: the claims list and drafts are checked. `scripts/check-launch-claims.mjs`, line with `check:launch-claims OK`. Job: CI / Lint & format.
  - Missing: videos, and every claim matched to its proof.
- **WEB-11** · Launch · **Manual**. Expected: Matches what is really stored, where, who can see it, and how long.
  - Nothing asserted. Searched for `where your data goes`, `company-data-inventory`: 1 test matches and does not assert it. A test keeps the internal data inventory in step with the code; none compares the public page.
- **WEB-12** · Launch · **Manual**. Expected: All work.
  - Nothing asserted. Searched for `copy every command`, `docs.*command`: no test matches. No script runs the commands in the docs.

### Operations

- **OPS-01** · Launch · **Manual**. Expected: Same image digest in both; health checks pass.
  - Nothing asserted. Searched for `same digest`, `promote.*digest`: no test matches. `deploy-console.yml` is written to deploy one digest; that is not a recorded staging and production run.
- **OPS-02** · Launch · **Partial**. Expected: `CLAWQL_MANAGED_MULTI_TENANT`, `CLAWQL_CONSOLE_ORIGIN`, `CLAWQL_PASSKEY_RP_ID`, `CLAWQL_CLIENT_IP_SOURCE`, `CLAWQL_STATE_DATABASE_URL`, `CLAWQL_PENDING_DATABASE_URL`, error capture, Vault address and role; database secrets via secretKeyRef.
  - Asserted: the chart refuses to render without the origin, passkey, multi-tenant and secret settings, and refuses database addresses in plain text. `scripts/kubernetes/test-helm-dashboard-templates.sh`, line with `missing CLAWQL_RATE_LIMIT_HMAC_SECRET secretKeyRef`. Job: Helm templates / Helm template scripts.
  - Missing: a settings dump from a running deployment, with the Vault role and error capture.
- **OPS-03** · Launch · **Partial**. Expected: The production profile refuses to start each time and names the setting (T30).
  - Asserted: the app refuses and names the origin. `apps/dashboard/src/lib/managed/hosted-startup.test.ts`, test `refuses to start hosted mode without CLAWQL_CONSOLE_ORIGIN`. Job: CI / Test (Node 25).
  - Asserted: the app refuses without `CLAWQL_PASSKEY_RP_ID`. `apps/dashboard/src/lib/managed/hosted-startup.test.ts`, test `refuses to start hosted mode without CLAWQL_PASSKEY_RP_ID`. Job: CI / Test (Node 25).
  - Asserted: the chart refuses all three. `scripts/kubernetes/test-helm-dashboard-templates.sh`, line with `CLAWQL_MANAGED_MULTI_TENANT unset`. Job: Helm templates / Helm template scripts.
  - Asserted: with hosted billing on, the app refuses to start without `CLAWQL_MANAGED_MULTI_TENANT`. `apps/dashboard/src/lib/managed/hosted-startup.test.ts`, test `refuses CLAWQL_HOSTED_BILLING=1 without CLAWQL_MANAGED_MULTI_TENANT=1`. Job: CI / Test (Node 25).
  - Missing: the app refusing without `CLAWQL_MANAGED_MULTI_TENANT` when hosted billing is off.
- **OPS-04** · Launch · **Partial**. Expected: Database, files, Vault, NATS and settings come back; a test org can sign in, open a thread, a document and its source; the audit chain verifies. Time and possible loss are recorded.
  - Asserted: an encrypted backup is restored into an empty database; a thread and a note open, the audit chain verifies, and time and loss are printed. `scripts/ops/backup-restore-e2e.ts`, line with `acs_t32_keep_thread`. Job: Backup restore drill / E2E encrypted backup, restore & tombstone replay.
  - Missing: last night's real backup, on staging, with a person signing in.
- **OPS-05** · Launch · **Partial**. Expected: Service recovers; no data loss.
  - Asserted: the deploy script rolls back when a check fails, using a fake Helm. `scripts/deploy/test-deploy-console-helm.sh`, line with `triggers automatic helm rollback to revision 7`. Job: CI / ShellCheck & actionlint.
  - Missing: a real rollback with no data lost.
- **OPS-06** · Launch · **Manual**. Expected: Restarts; in-flight calls fail cleanly; nothing runs twice.
  - Nothing asserted. Searched for `gateway.*SIGKILL`, `kill.*gateway`: 2 tests match and none asserts it. Kill tests cover saving a note and queued computer commands, not a gateway with calls in progress.
- **OPS-07** · Launch · **Partial**. Expected: Each reaches Daniel's phone with a link to a runbook.
  - Asserted: each of the 15 alerts fires when its problem is simulated. `packages/clawql-observability/src/alerting/launch-alerts.test.ts`, line with `fires ${scenario.expectedAlert} when triggered`. Job: CI / Test (Node 25).
  - Asserted: each has a runbook that exists. `packages/clawql-observability/src/alerting/launch-alerts.test.ts`, test `loads every launch alert rule, validates all runbooks exist on disk, and matches Helm template parity`. Job: CI / Test (Node 25).
  - Missing: each alert reaching Daniel's phone.
- **OPS-08** · Launch · **Manual**. Expected: Email or form reaches a person; answered within the stated time.
  - Nothing asserted. Searched for `support (email|form|address|request)`: no test matches. Needs a person to answer. Daniel runs it.
- **OPS-09** · Launch · **Partial**. Expected: Console API p95 under 500 ms; gateway overhead p95 under 300 ms, excluding upstream provider time; errors under 0.5%; audit entries equal calls made.
  - Asserted: a 10-minute run gave console p95 31.85 ms, gateway p95 11.74 ms, no errors, and 6,000 audit entries for 6,000 calls. `docs/release/t31-load-report.md`, line with `31.85 ms`. Job: run by hand.
  - Missing: a 10-minute run on the last release candidate.
- **OPS-10** · Launch · **Partial**. Expected: `npm i clawql-mcp` starts and runs a provider call; `ontologiql` and `clawql` both work and print the same version.
  - Asserted: `ontologiql` and `clawql` both start and print the same version. `src/onboarding/cli-bin-alias.test.ts`, test `point to the same entrypoint and print the same version`. Job: CI / Test (Node 25).
  - Missing: a clean install of the published packages, and a provider call. CI installs packages packed from the repository.
- **OPS-11** · Launch · **Partial**. Expected: Everything works; nothing is lost or done twice.
  - Journey step 20 (`run.mjs`): steps 1 to 18 must pass on two consoles and two gateways, and both of each must have served requests.
  - Missing: a check that nothing was done twice, and three green runs.
- **OPS-12** · Launch · **Partial**. Expected: None lost.
  - Asserted: two processes make 1,000 changes and none is lost. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `two processes making 1,000 changes to one store lose none`. Job: CI / JSON state Postgres helper.
  - Asserted: two servers that change one store at once lose nothing. `apps/dashboard/src/lib/managed/live/two-server.postgres.integration.test.ts`, test `Two servers adding different connections concurrently preserve both in accounts.json, registry.json, and Vault (CAS) with zero lost entries`. Job: CI / JSON state Postgres helper.
  - Missing: 1,000 changes made by two servers.
- **OPS-13** · Launch · **Covered by CI**. Expected: Nothing returned, even with the filter removed (T29).
  - Asserted: with no filter in the query, only Org A's rows come back. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `a login-role query for org A cannot return org B or empty-org rows`. Job: CI / JSON state Postgres helper.
  - Asserted: a row with no org never does. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `a query made for an org never returns a row with no org`. Job: CI / JSON state Postgres helper.
- **OPS-14** · Launch · **Partial**. Expected: A clear error everywhere; never an empty org.
  - Asserted: reads fail with "state database unavailable" and never return an empty org. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `database down gives a clear error and never an empty org`. Job: CI / JSON state Postgres helper.
  - Asserted: the gateway returns 503 with a plain message. `src/composition/gateway-auth.postgres.integration.test.ts`, test `database outage returns 503 with a fixed body and no database URL`. Job: CI / JSON state Postgres helper.
  - Missing: what the console pages show.
- **OPS-15** · Launch · **Covered by CI**. Expected: Counts and hashes match; the second run changes nothing; a damaged file stops it.
  - Asserted: count and hash are reported. `src/onboarding/state-cli.test.ts`, test `dry-run reports count and SHA-256 hash without writing rows or changing permissions`. Job: CI / JSON state Postgres helper.
  - Asserted: a second run gives the same hashes. `packages/clawql-core/src/utils/postgres-json-state.integration.test.ts`, test `migration twice is safe and leaves files as a read-only copy`. Job: CI / JSON state Postgres helper.
  - Asserted: a damaged file stops it with nothing half moved. `src/onboarding/state-cli.test.ts`, test `aborts cleanly when any store file is corrupt without partially migrating earlier stores`. Job: CI / JSON state Postgres helper.
- **OPS-16** · Launch · **Partial**. Expected: Nothing lost.
  - Journey step 21 (`run.mjs`): steps 3 to 8 run while the console is replaced; traffic must move to the new version and the thread history must remain.
  - Missing: a turn that is running at the switch being checked to its end.
- **OPS-17** · Launch · **Partial**. Expected: Valid; signs in and answers a chat.
  - Asserted: the chart with the dashboard on renders and is valid. `scripts/kubernetes/test-helm-dashboard-templates.sh`, line with `kubeconform`. Job: Helm templates / Helm template scripts.
  - Missing: an install in a throwaway cluster that signs in and answers a chat.
- **OPS-18** · Launch · **Covered by CI**. Expected: Does not run as root; an upload works.
  - Asserted: the production image does not run as user 0 and accepts an upload. `apps/dashboard/scripts/docker-nonroot-smoke.sh`, line with `id -u`. Job: CI / Dashboard Docker smoke.
- **OPS-19** · Launch · **Partial**. Expected: Targets in T31 met; numbers published.
  - Asserted: 200 computers, 20 terminals and 100 chats connected with no errors, and the numbers are published. `docs/release/t31-load-report.md`, line with `200 / 200`. Job: run by hand.
  - Missing: the 200, 20 and 100 connection test on the last release candidate.
- **OPS-20** · Launch · **Covered by CI**. Expected: It works and shows the outage.
  - Asserted: with everything down the page still loads and says "Major Outage". `packages/clawql-observability/src/status-page/server.test.ts`, test `stays UP and serves HTML + JSON reporting major_outage when the entire product is down`. Job: CI / Test (Node 25).

### Stage 2 and Stage 3

- **LOC-01** · Later · **Manual**. Expected: Model answers with the key and refuses without it; nothing doubled; nothing left behind.
  - Nothing asserted. Searched for `ontologiql connect`: no test matches. The setup command (T12) is not built.
- **LOC-02** · Later · **Manual**. Expected: Works from the installed app; the key never reaches our servers.
  - Nothing asserted. Searched for `phone.*local model`: no test matches. A phone reaching a local model (T13) is not built.
- **LOC-03** · Later · **Manual**. Expected: Marked Interrupted, then completes.
  - Nothing asserted. Searched for `lock.*continue`: no test matches. T13 is not built.
- **LOC-04** · Later · **Manual**. Expected: Refused; the removed phone gets 401 and others still work.
  - Nothing asserted. Searched for `remove.*phone`, `stranger`: 6 tests match and none asserts it. T13 is not built.
- **LOC-05** · Later · **Manual**. Expected: Works; nothing connects to Tailscale; certificate checks stay on.
  - Nothing asserted. Searched for `headscale`: 14 tests match and none asserts it. Unit tests cover Headscale keys and names, not a full setup (T46).
- **ALR-01** · Later · **Partial**. Expected: Opens the right thread; the alert has no message text or tool name.
  - Asserted: an alert links to the right thread and leaves out the prompt text. `apps/dashboard/src/lib/managed/live/agent-chat-push.test.ts`, test `builds a deep link and omits prompt secrets from the payload`. Job: CI / Test (Node 25).
  - Missing: opening the alert on a phone and approving (T17), and the tool name being left out. Another test in the same file expects the approval question in the alert.
- **ALR-02** · Later · **Manual**. Expected: No more alerts.
  - Nothing asserted. Searched for `push.*removed`: no test matches. No test checks alerts for a removed member (T17).
- **MCS-01** · Later · **Manual**. Expected: Works after approval; turned off when changed; stops at once when removed.
  - Nothing asserted. Searched for `custom MCP`: no test matches. Project MCP servers are tested on self-hosted; the customer feature (T18) is not built.
- **MCS-02** · Later · **Manual**. Expected: All refused; Org A's server receives nothing.
  - Nothing asserted. Searched for `custom MCP`: no test matches. No test covers internal addresses or another org's server for T18.
- **MCS-03** · Later · **Manual**. Expected: Other tools are hidden and refused; changes apply on the next request; a deleted group allows nothing.
  - Nothing asserted. Searched for `tool group`: no test matches. Tool groups (T19) are not built.
- **CMP-01** · Later · **Manual**. Expected: Each has its own worktree; one failing does not stop the others; nothing merges by itself.
  - Nothing asserted. Searched for `compare.*agents`: no test matches. Journey step 22 has a title only (T23).
- **SHR-01** · Later · **Manual**. Expected: Works. If it dies, another finishes with one clean answer. If none is on, it waits and no cloud model is used.
  - Nothing asserted. Searched for `shared computer`: no test matches. Shared computers (T26) are not built.
- **SHR-02** · Later · **Manual**. Expected: The question starts within the next two jobs; the owner's own work goes first.
  - Nothing asserted. Searched for `shared computer`: no test matches. T26 is not built; document reading has its own fair queue.
- **SHR-03** · Later · **Manual**. Expected: Runs in a container that cannot reach her files, logins or network; comes back as a diff.
  - Nothing asserted. Searched for `shared.*coding`: no test matches. T27 is not built.
- **LCL-01** · Later · **Manual**. Expected: Sign in, upload, ask and open the source all work; no outside connection.
  - Nothing asserted. Searched for `Ontologiql Local`: 1 test matches and does not assert it. Ontologiql Local (T25) is not built; journey step 25 has a title only.
- **LCL-02** · Later · **Manual**. Expected: Verify fails and names what got out.
  - Nothing asserted. Searched for `verify.*network`: no test matches. The verify command (T25) is not built.
- **LCL-03** · Later · **Manual**. Expected: Everything is back.
  - Nothing asserted. Searched for `local.*restore`: no test matches. T25 is not built; the restore drill covers Cloud.

### Every page

- **UX-01** · Launch · **Partial**. Expected: Helpful empty state with a next step; no demo data.
  - Asserted: every page loads for a new org with no demo data. `apps/dashboard/e2e-cloud/specs/anti-demo/fixture-leak.spec.ts`, test `anti-demo: production empty org — no Acme/Northwind/4242/acme.example on any managed page`. Job: Console anti-demo / Production empty-org anti-demo.
  - Missing: a helpful next step on each page.
- **UX-02** · Launch · **Partial**. Expected: Clear error with retry; no blank page or raw error.
  - Asserted: an offline notice appears and clears. `apps/dashboard/e2e-cloud/specs/smoke/t39-accessibility.spec.ts`, test `offline banner appears when browser goes offline and clears online`. Job: Console anti-demo / Production empty-org anti-demo.
  - Missing: a failing request on each page, with a way to retry.
- **UX-03** · Launch · **Partial**. Expected: Usable: nothing cut off, menus stack.
  - Asserted: pages do not scroll sideways at phone width and buttons are at least 44 px. `apps/dashboard/e2e-cloud/specs/smoke/t39-accessibility.spec.ts`, test `zero horizontal overflow and >=44px interactive buttons at ${vp.name}`. Job: Console anti-demo / Production empty-org anti-demo.
  - Missing: menus that stack.
- **UX-04** · Launch · **Manual**. Expected: Every control reachable, focus visible.
  - Nothing asserted. Searched for `keyboard`, `Tab\b.*focus`: 2 tests match and none asserts it. Only a nightly spec presses Tab, and no workflow runs it.
- **UX-05** · Launch · **Covered by CI**. Expected: No serious issues.
  - Asserted: 14 console pages have no serious or critical finding, in light and dark. `apps/dashboard/e2e-cloud/specs/smoke/t39-accessibility.spec.ts`, test `zero serious/critical axe-core WCAG 2.1 AA violations in ${colorScheme} mode`. Job: Console anti-demo / Production empty-org anti-demo.
- **UX-06** · Launch · **Covered by CI**. Expected: No "Coming soon" anywhere. A disabled control only explains a permission (T28).
  - Asserted: every page's source, as admin and as member, has no "coming soon" and only approved reasons for a disabled control. `apps/dashboard/src/lib/managed/unfinished-controls.scan.test.ts`, test `finds no unfinished control on any page as %s`. Job: CI / Test (Node 25).
  - Note: Read from the source of each page, not from a browser.
- **UX-07** · Launch · **Manual**. Expected: State persists exactly.
  - Nothing asserted. Searched for `reload.*persist`: 1 test matches and does not assert it. Single settings are tested for being saved; no test reloads after each change.
- **UX-08** · Launch · **Partial**. Expected: Sign up, add a key, pair a computer, agent change, approval, pull request, upload, cited answer, invite, remove, export, delete all succeed (T22).
  - Journey step 7 (`run.mjs`): agent change, terminal, preview and pull request; steps 1 to 6 cover sign-up, key, upload, answer, computer and approval, and steps 13 to 17 cover invite, remove and delete.
  - Missing: export, and a complete run. `signupOrg` throws at step 1 on this main.

## What T40 still has to do

1. Wait for T22, T32, T33, T34, T35, T36 and T37, and for the last T38a candidate.
2. Run every Launch row on those exact images on staging. Save the evidence with secrets removed.
3. Leave every Daniel row blank until he runs it.
4. Run the plan three times. A row that passes only sometimes is a failure.
