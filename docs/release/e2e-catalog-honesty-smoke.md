# Cloud E2E catalog honesty — Smoke subset

**Scope:** Prefer product witnesses over `POST /api/e2e/scenario` self-cert for go-live Smoke cases where public surfaces already exist (keys / review / billing portal / auth).

## Landed (this pass)

| ID       | Before                                                 | After                                                                                                    |
| -------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `REV-02` | `approveReview({ keyKind, pinVerified })` façade       | CDP WebAuthn approve + CRM + `/audit`                                                                    |
| `SI-01`  | Stale “Okta connected” UI copy (no product auth route) | Settings sales-assisted identity-provider SSO + `GET /api/auth/sso` honesty                              |
| `SU-08`  | store_iap entitlements only                            | Same + product `POST /api/managed/billing/portal` refuses inventing Stripe URL under fixture + Usage CTA |

`/api/e2e/scenario` is documented arrange-only; quarantine stubs stay ignored by Playwright.

## Remaining gaps

- Completed browser IdP login (Supabase → enterprise identity provider) when Auth secrets are absent.
- Live Stripe Customer Portal URL (`CLAWQL_MANAGED_DATA_SOURCE=live` + customer id).
- Nightly review/approve paths that still use the pinVerified façade (use Smoke `REV-02` as the CDP template).
- Phone NFC Manual skips (`REV-13`, `UX-09`).

See also: `apps/dashboard/e2e-cloud/README.md` (Pass-when rule + Smoke honesty table).
