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

## Coverage

```bash
npm run test:e2e:cloud:catalog
```

Fails if any catalog ID is missing from its tier’s specs, appears in the wrong tier, or is double-counted across files. That is how `38 + 162 + 2 = 202` stays honest (not “161 Nightly titles”).

PhoneApprove `store_iap` is covered by fixture rails (`SU-08` / `SU-09` / `ADM-20`) via `POST /billing/store/verify` — no App Store / Play secrets required.

## Production builds

The dashboard Dockerfile **deletes** `src/app/api/e2e` before `next build`. CI runs the production image and expects `404` for `/api/e2e/*`.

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
CLAWQL_CLOUD_E2E_REPEAT=3 npm run test:e2e:cloud:nightly
```

## Anti-demo gate (production empty org)

The 202 catalog scenarios seed the **Acme** fixture world, so they cannot catch
demo-data leaks on a fresh managed console. The anti-demo project boots
`NODE_ENV=production` with an empty new org (Supabase stub + live empty mocks)
and fails if any banned fixture string renders on a managed page:

| Banned | Examples |
|---|---|
| Acme | `Acme Robotics`, workspace copy |
| Northwind | MSA / CRM counterparty |
| `acme.example` | emails / hosts |
| 4242 | Stripe test PAN / “Visa ending 4242” |
| related | `Dana Reyes`, `org_acme*`, `cqk_fixture_*` |

```bash
# Builds (once) + next start on :3042 with empty-org stub — no E2E harness / auth mock
npm run test:e2e:cloud:anti-demo --prefix apps/dashboard

# Reuse an already-running anti-demo server
CLAWQL_ANTI_DEMO_START=0 CLAWQL_CLOUD_E2E_BASE_URL=http://127.0.0.1:3042 \
  npm run test:e2e:cloud:anti-demo --prefix apps/dashboard
```

Unit matcher + production empty live-payload checks:

```bash
npm run test --prefix apps/dashboard -- src/lib/managed/anti-demo-fixture-strings.test.ts
```

Expected on main until W1 wires pages off hardcoded fixtures: the Playwright
crawl **fails** when Home/Sessions/etc. still render Acme/Northwind copy.
