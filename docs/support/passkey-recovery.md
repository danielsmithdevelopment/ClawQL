# Support runbook — lost all approval passkeys

**Audience:** ClawQL support / on-call (internal). **Not** a customer-facing or docs-site page.  
**When:** A customer can still sign in (identity provider / Supabase) but has **no usable approval passkeys**, and self-serve re-enroll is blocked because leftover credential records require proving an existing key.  
**Not for:** Routine “add a second key” help while at least one key still works — that is Profile → **Add a key**.

Related (internal): [`../security/support-impersonation.md`](../security/support-impersonation.md) · passkey product notes [`../security/clawql-auth-oidc-stepup.md`](../security/clawql-auth-oidc-stepup.md) · wire surfaces [`../security/dynamic-pass-d6-wire-surfaces.md`](../security/dynamic-pass-d6-wire-surfaces.md)

**Threat model (why identity ≠ “can sign in by email”):** Losing every approval passkey is exactly the story an **email-account takeover** would tell. Approval passkeys gate Approver actions. Treat “I control the inbox / can complete a magic link” as **necessary but not sufficient**. Always notify other admins, hold for a cancel window, and (for single-admin orgs) require a billing fact only the real customer would know — before clearing any credential rows.

---

## 1. Verify identity (before any host change)

Do **not** proceed on chat alone. Record checks in the ticket (no secrets).

| Check                        | What to collect / confirm                                                                                                                                                          | Pass bar                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Email ownership**          | Account email matches the org person who will re-enroll; prove control via a fresh magic-link / password reset / SSO login the customer completes while on the call or in-thread   | Customer signs in to the managed console as that user   |
| **Billing admin / role**     | Requester is **Owner**, **Admin**, or the named billing contact for the org (Stripe customer email / console Team role)                                                            | Ticket names role + how verified                        |
| **Org id**                   | Console org id (or deploy `CLAWQL_MANAGED_ORG_ID`) the customer states matches billing / provision records                                                                         | Single org id written on the ticket; no path separators |
| **Single-admin org (extra)** | If the org has **only one** Owner/Admin (or only one person who can receive the §2 notify), do **not** rely on email sign-in alone — see [§1.1](#11-single-admin-org--extra-check) | Ticket records the extra check + pass/fail              |

Refuse if the requester cannot prove email ownership for the affected subject, or if org id / billing admin do not line up. Prefer a second ClawQL operator countersign on production Cloud hosts.

**Never ask for or accept:** session cookies, access/refresh JWTs, API keys (`cqk_…`), vault contents, recovery codes pasted into chat, or screenshots that include secrets.

### 1.1 Single-admin org — extra check

When there is **no second org admin** who can receive (and cancel) the §2 notification, require **one** fact only the real customer / billing contact would know — for example:

- **Last Stripe invoice:** amount **and** invoice date (or invoice number + amount), confirmed against Stripe / billing records the operator looks up independently — **not** values the requester pastes first into chat for you to “verify.”
- Ask the customer for the amount and date (or number); operator confirms match on the Stripe customer for that org. Mismatch ⇒ refuse / escalate.

Record the check type and result on the ticket (e.g. “last invoice amount+date matched Stripe”); do **not** paste full card numbers, bank details, or raw Stripe secrets into the ticket.

Multi-admin orgs still use §1 email + role + org id; the Stripe extra check is **required** for single-admin (or sole-reachable-admin) orgs and **optional** as an additional bar when something feels off.

---

## 2. Notify admins and wait (before clearing credentials)

`POST /api/managed/passkey-recovery` with `action=request` records the reset, writes one notice per admin, and holds credential clearing until the cancel window ends. Each notice is emailed through the product's email provider, or posted to `CLAWQL_PASSKEY_RECOVERY_NOTIFY_URL` instead when that is set. Compare `noticesSent` with `noticeCount` in the answer (the audit entry has both): when it is lower, email the remaining people from the support mailbox by hand. Do **not** clear credentials during the hold.

### 2.1 Notify

Before any edit to `webauthn-credentials.json`:

1. Email the **affected account** (the subject who lost keys).
2. Email **every other Owner/Admin** on that org (Team roster / billing contacts). If the only admin is the requester, you still email that account, and §1.1’s extra check is mandatory.
3. Message content (no secrets): org id, that a **passkey recovery reset was requested**, ticket id, that credentials will **not** be cleared until the waiting period ends, and how to **cancel** (reply to the ticket / support address with a clear cancel request).
4. Log on the ticket: UTC send time, recipient list (emails only), and mailbox used.

### 2.2 Waiting period

1. Default hold: **24 hours** from the last notify send (longer if the customer asks, or if timezone / weekend coverage is weak — note the chosen end time on the ticket).
2. Anyone notified may **cancel** during the hold. On cancel: stop the reset, leave credentials untouched, close or escalate the ticket, and note who cancelled.
3. Do **not** remove credential rows, enroll under the customer’s account, or “pre-clear” the store during the hold.
4. After the hold ends with **no cancel**, a second operator (preferred on Cloud production) confirms identity checks from §1 are still on file, then proceed to §4.

Emergency shorten of the hold requires **two** ClawQL operators + written justification on the ticket (still after §1 / §1.1). Prefer keeping the full 24h.

---

## 3. Why self-serve is stuck

Managed approval passkeys are **not** the identity-provider login key. They live in the dashboard WebAuthn store and gate Approver actions (`POST /api/managed/review`, security-key enroll/revoke, etc.).

| Path                         | Code / API                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credential store             | `$CLAWQL_HOME/…/Dashboard/webauthn-credentials.json` — see §4                                                                                                              |
| Enrollment audit             | `$CLAWQL_HOME/…/Dashboard/passkey-enrollments.jsonl`                                                                                                                       |
| HTTP surface                 | `GET`/`POST` `/api/managed/security-keys` — [`apps/dashboard/src/app/api/managed/security-keys/route.ts`](../../apps/dashboard/src/app/api/managed/security-keys/route.ts) |
| Browser enroll / revoke      | [`apps/dashboard/src/lib/managed/enroll-passkey.client.ts`](../../apps/dashboard/src/lib/managed/enroll-passkey.client.ts) (Profile **Add a key**)                         |
| Server verify / two-key rule | [`apps/dashboard/src/lib/managed/approve-webauthn.ts`](../../apps/dashboard/src/lib/managed/approve-webauthn.ts) (`MIN_APPROVER_KEYS = 2`)                                 |

If **any** approver credential remains for that `subjectId`, **additional** enroll requires `enroll_gate_challenge` (prove an existing passkey). Revoke also refuses to leave fewer than **two** approver keys. Dead keys with no hardware left ⇒ no self-serve path; support must clear that subject’s rows so **first-key** enroll (fresh `auth_time`, never `iat`) can run again.

---

## 4. Locate the store under `$CLAWQL_HOME`

Resolve home: `CLAWQL_HOME`, else Obsidian vault path, else `~/.ClawQL` (dashboard managed code may use `cwd/.clawql` when unset — confirm on the host).

Org partition ([`org-home.ts`](../../apps/dashboard/src/lib/managed/org-home.ts)):

| Mode                                                                      | Credentials file                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Single-tenant (no multi-tenant flag / bound org)                          | `$CLAWQL_HOME/Dashboard/webauthn-credentials.json`              |
| Multi-tenant (`CLAWQL_MANAGED_MULTI_TENANT=1` or `CLAWQL_MANAGED_ORG_ID`) | `$CLAWQL_HOME/orgs/<orgId>/Dashboard/webauthn-credentials.json` |

Shape (public keys only — still treat as sensitive):

```json
{
  "credentials": [
    {
      "subjectId": "<user id>",
      "credentialId": "<base64url id>",
      "publicKeyBase64Url": "…",
      "counter": 0,
      "label": "Security key …",
      "canApprove": true,
      "enrolledAt": "…"
    }
  ]
}
```

Optional: empty or stale challenges under `…/Dashboard/approve-challenges/` — safe to leave; they expire.

---

## 5. Safe reset / re-enroll steps

Work on the **correct org partition only**. Prefer a second operator for Cloud production. **§1 identity and §2 notify + waiting period must be complete** before step 4 (remove rows).

1. **Ticket freeze** — org id, subject email / user id, reason (`lost_all_passkeys`), identity checks from §1 (including §1.1 when applicable), notify recipients + waiting-period end UTC from §2.
2. **Backup** — copy `webauthn-credentials.json` to a private operator path named with ticket id + UTC (mode `0600`). Do not attach the backup to the customer thread.
3. **Inspect** — list credentials for the affected `subjectId` only. Confirm no other org’s rows are in scope.
4. **Remove dead rows for that subject** — only after the §2 hold ends with no cancel. Rewrite the file with those entries omitted (keep every other subject’s credentials). Use the same atomic pattern as the app when possible (write temp → rename). File mode should stay `0600`, directory `0700`.
5. **Do not** delete all of `$CLAWQL_HOME`, WORM under `$CLAWQL_HOME/worm/`, Memory, vault, or other orgs’ `orgs/<id>/` trees.
6. **Customer re-enrolls (first key)** — customer **signs in again** (interactive session so `auth_time` is fresh; default window 5 minutes / `FIRST_PASSKEY_RECENT_AUTH_SECONDS`), opens **Profile**, clicks **Add a key**. That drives `enroll_challenge` → WebAuthn registration → `enroll_verify` via `/api/managed/security-keys` ([`enroll-passkey.client.ts`](../../apps/dashboard/src/lib/managed/enroll-passkey.client.ts)).
7. **Two-key rule (mandatory before close)** — immediately enroll a **second** approver key (second hardware key or a distinct authenticator). Org policy keeps at least two keys that can approve (`MIN_APPROVER_KEYS`). Do not close the ticket with a single key.
8. **Smoke** — Approver completes one low-risk Review approve (or a non-production check) with the new key so assertion verify is proven end-to-end.
9. **Confirm audit** — see §6.

---

## 6. Audit expectations

| Record                  | Where                                                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Support ticket          | Identity checks (§1 / §1.1), notify recipients + send/hold/cancel times (§2), org id, subject id, operator names, backup path (host-local), UTC timestamps — **no** credential JSON or secrets |
| Enrollment JSONL        | `…/Dashboard/passkey-enrollments.jsonl` (`passkey.enroll` / first vs additional)                                                                                                               |
| Managed Audit UI        | Runtime entries from enroll notify path (`passkey.enroll`)                                                                                                                                     |
| Impersonation (if used) | Only for UI diagnosis — [`support-impersonation.md`](../security/support-impersonation.md); never use View-as to approve on the customer’s behalf                                              |

Leave WORM and managed audit **on**. Recovery is a credential-store edit + normal enroll, not an audit mute.

---

## 7. What support must NOT do

- Skip **§2 notify** or clear credentials **during** the waiting period (except two-operator emergency shorten documented on the ticket).
- Treat “customer can sign in by email” as the **only** identity bar — especially for single-admin orgs (use §1.1).
- Paste or request **secrets** (JWTs, cookies, `cqk_` keys, vault material, private keys, full credential JSON) into tickets, chat, email, or vault memory.
- Set `CLAWQL_E2E_HARNESS=1`, `CLAWQL_MANAGED_AUTH_MOCK`, or accept `e2e-passkey` — production managed **refuses** harness boot; never “fix” approvals with mocks.
- Disable **WORM** (`CLAWQL_WORM_ENABLED=0`) or delete worm / audit files to “clean up” the incident.
- Turn off passkey / Approver gates, or lower rate limits on `/api/managed/security-keys` for convenience.
- Wipe the entire `$CLAWQL_HOME` or another org’s `orgs/<orgId>/` partition.
- Complete Review **approve** while impersonating the customer.
- Publish this runbook on www, docs.clawql.com, or marketing pages.

---

## 8. Aftercare (customer-facing advice — short)

- Keep **two** approver keys in different places (e.g. primary laptop + spare hardware key).
- Label keys in Profile so revoke stays intentional.
- Losing one key while the other still works is self-serve: prove the remaining key, revoke the lost one, enroll a replacement — still stay at ≥2.
