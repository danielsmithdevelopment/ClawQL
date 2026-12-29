# ClawQL Cloud E2E catalog

202 catalog IDs (`catalog/scenarios.ts`) exercised by Playwright under `specs/`.

## Pass-when rule (portable suite)

| Surface | Allowed for |
|---|---|
| `/api/e2e/reset`, `/api/e2e/control`, other `/api/e2e/*` arrange helpers | **Arrange state and inject faults only** |
| Production-shaped paths: `/v1`, `/mcp`, `/events`, `/events/inbound/stripe`, `/audit`, `/decision`, `/billing/*`, `/session/*`, `/org/*`, `/sync/*`, `/gateway/*` | **Assert results** (and prefer for arrange when a product path exists) |
| Managed console UI (Playwright) | Assert person-visible Pass-when |
| Webhook receiver `:4091` | Assert delivery / signatures |

Never use `POST /api/e2e/scenario` or `getWitness()` as Pass-when.  
Never treat Manual NFC skips as passes.

`CLAWQL_E2E_HARNESS=1` is required for harness handlers. Managed console alone must **not** enable god-mode.

## Smoke honesty (go-live subset)

Highest-value Smoke cases for keys / review / billing portal / auth now prefer product witnesses:

| ID | Pass-when surface |
|---|---|
| `KEY-01` | CDP WebAuthn register + `/audit` + Profile UI |
| `REV-02` | CDP WebAuthn approve + `/mcp` write + CRM + `/audit` (not `approveReview({ keyKind })`) |
| `SU-08` | `/billing/store/verify` + entitlements + product `POST /api/managed/billing/portal` (fixture refuses inventing a Stripe URL) + Usage UI |
| `SI-01` | Settings identity-provider SSO copy + no password form + product `GET /api/auth/sso` |

`POST /api/e2e/scenario` runners remain arrange-only (quarantined stubs under `specs/_quarantine/`). Do not re-enable them as Pass-when.

### Remaining gaps (honest)

- Full browser IdP login (Supabase → Okta/Keycloak) when secrets are absent — `SI-01` witnesses SSO **start** honesty, not a completed IdP round-trip.
- Live Stripe Customer Portal URL requires `CLAWQL_MANAGED_DATA_SOURCE=live` + `CLAWQL_STRIPE_CUSTOMER_ID`; fixture correctly returns 400.
- Phone NFC (`REV-13`, `UX-09`) stays Manual skip.
- Many Nightly approvals still use `approveReview({ pinVerified })` façade; prefer CDP where keys matter (Smoke `REV-02` is the template).

## Coverage

```bash
npm run test:e2e:cloud:catalog
```

Fails if any catalog ID is missing from its tier’s specs, appears in the wrong tier, or is double-counted across files. That is how `38 + 162 + 2 = 202` stays honest (not “161 Nightly titles”).

PhoneApprove `store_iap` is covered by fixture rails (`SU-08` / `SU-09` / `ADM-20`) via `POST /billing/store/verify` — no App Store / Play secrets required.

## Production builds

The dashboard Dockerfile **deletes** `src/app/api/e2e` before `next build`. CI runs the production image and expects `404` for `/api/e2e/*` (see `.github/workflows/ci.yml` — “Production image must 404 /api/e2e/*”). Helm and Pulumi refuse `CLAWQL_E2E_HARNESS=1` on managed dashboard env. Production managed also refuses boot if the flag is set (V1).

## Production / live verify

Human check on the **live** managed console origin (for example `https://cloud.ontologiql.com` once DNS and ingress are up). Do **not** set `CLAWQL_E2E_HARNESS` in production.

```bash
# Replace with the live console origin. Expect HTTP 404 for every path.
ORIGIN="${CLAWQL_CLOUD_ORIGIN:?set live console origin}"
for path in /api/e2e/control /api/e2e/reset /api/e2e/scenario /api/e2e/audit; do
  code=$(curl -sS -o /dev/null -w "%{http_code}" "${ORIGIN}${path}")
  echo "${path} → ${code}"
  test "${code}" = "404"
done
```

Pass criteria: each path returns **404** (route compiled out, or harness disabled). Any **2xx/3xx/5xx** from a live harness handler is a go-live fail. Local non-image `next dev` with `CLAWQL_E2E_HARNESS` unset should also 404 via the runtime gate; the production image strip is the stronger witness.

## Closing remaining integrations

| Area | Approach |
|---|---|
| WebAuthn | CDP virtual authenticator (`helpers/webauthn-cdp.ts` + `webauthn-ceremony.ts`). Use `localhost` rpId. KEY/SI ceremonies migrated. |
| Stripe | `/billing/checkout` Session + `/events/inbound/stripe` (`stripe listen` / signed helper) |
| Store IAP (PhoneApprove) | `/billing/store/verify` + `/billing/entitlements` (fixture_iap_* tokens; live sheets after Day-0) |
| Okta | Live Keycloak Admin API → `/sync/scim` (`helpers/keycloak.ts`); Compose CI smoke |
| Multi-instance | Compose kill (`helpers/compose.ts`) → `/gateway/restart`; CI `smoke-compose.sh` |
| NFC (REV-13, UX-09) | Physical phone — Manual `test.skip` (only true CI impossibility) |

## Run

```bash
# Console with CLAWQL_E2E_HARNESS=1 + webhook :4091
CLAWQL_CLOUD_E2E_REPEAT=3 npm run test:e2e:cloud
```

The nightly specs start their own server and webhook receiver, one spec file at a
time. They run every night on `main` in the job **Nightly console specs**
(`.github/workflows/behavioral-staging.yml`) and never on pull requests.

```bash
CLAWQL_CLOUD_E2E_REPEAT=1 npm run test:e2e:cloud:nightly
```

## Anti-demo gate (production empty org)

The 202 catalog scenarios seed the **Acme** fixture world, so they cannot catch
demo-data leaks on a fresh managed console. The anti-demo project boots
`NODE_ENV=production` with an empty new org (**fake Supabase** `/auth/v1/user`
stub + access-token cookie + live empty API mocks — **no**
`CLAWQL_ANTI_DEMO_EMPTY_ORG` product bypass) and fails if any banned fixture
string renders on a managed page.

**Banned list:** derived at module load from distinctive strings in
`src/lib/managed/fixtures.ts` + `fixtures-ops.ts` (fixture ids like
`sess_7f2a91c4` / `ct_4471`, `@acme.example` emails, hosts, Title-Case
persona/org names, card copy, and Acme/Northwind tokens present in those
files) — see `anti-demo-fixture-strings.ts`. Not a short hand-maintained list.

**Coverage:** launch `SIDEBAR_ROUTES` (includes `/memory`) plus nav-hidden deep links
(`/skills`, `/gateway`, `/automations`) and `/profile`. Launch sidebar includes `/agent-chat` and `/sessions`.
Hidden surfaces stay off the launch sidebar (#1710) but are still crawled so
direct URL visits cannot leak Acme/fixture copy.

**CI:** workflow `Console anti-demo` → job `Production empty-org anti-demo`
(`.github/workflows/console-anti-demo.yml`). Required fail-closed after #1702
empty-org wiring.

```bash
# Builds (once) + next start on :3042 with empty-org stub — no E2E harness / auth mock
npm run test:e2e:cloud:anti-demo --prefix apps/dashboard

# Reuse an already-running anti-demo server
CLAWQL_ANTI_DEMO_START=0 CLAWQL_CLOUD_E2E_BASE_URL=http://127.0.0.1:3042 \
  npm run test:e2e:cloud:anti-demo --prefix apps/dashboard
```

The same run includes `specs/anti-demo/hosted-console.spec.ts`: launch rows that describe
a screen, on the same build in hosted mode. `helpers/hosted-console.ts` starts that
console on port 3062 with a sign-in service that keeps real sessions
(`src/test-utils/supabase-auth-fake.ts`).

Unit matcher + production empty live-payload checks:

```bash
npm run test --prefix apps/dashboard -- src/lib/managed/anti-demo-fixture-strings.test.ts
```
