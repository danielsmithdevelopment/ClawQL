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

The dashboard Dockerfile **deletes** `src/app/api/e2e` before `next build`. CI runs the production image and expects `404` for `/api/e2e/*` (see `.github/workflows/ci.yml` — “Production image must 404 /api/e2e/*”). Helm and Pulumi refuse `CLAWQL_E2E_HARNESS=1` on managed dashboard env. Production managed also refuses boot if the flag is set (V1).

## Production / live verify

Human check on the **live** managed console origin (for example `https://cloud.clawql.com` once DNS and ingress are up). Do **not** set `CLAWQL_E2E_HARNESS` in production.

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
CLAWQL_CLOUD_E2E_REPEAT=3 npm run test:e2e:cloud:nightly
```
