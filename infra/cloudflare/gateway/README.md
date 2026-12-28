# ClawQL edge gateway Worker

> **Lags ClawQL 8.0.0.** This Worker is a pre-8.0 parallel MCP (hardcoded catalog, D1 audit, no `ProviderPlugin`). It **must** be updated to 8.0.0 and the current plugin / empty-catalog / skills design before it is treated as product MCP. Canonical server: Node `clawql-mcp` / Helm `manifests/charts/clawql-mcp`. See [../README.md](../README.md) and [migrate to 8.0](../../../docs/getting-started/migrate-to-8.0.md).

Cloudflare gateway for Developer / Teams / trial / demo tenants, with Phase 2 IDP reverse-proxy for Shared+.

**Fabric ladder:** [gateway-fabric.md](../../../docs/deployment/gateway-fabric.md).

**Bindings** (match Pulumi `edge` profile):

| Binding                   | Purpose                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `CLAWQL_VAULT`            | R2 vault (`tenant-{id}/vault/Memory/…`)                        |
| `CLAWQL_SEMANTIC_CACHE`   | KV Layer 5 cache                                               |
| `CLAWQL_TENANTS`          | D1 tenants + audit + vault index                               |
| `CLAWQL_QUEUE`            | Optional request fan-out                                       |
| `CLAWQL_GATEWAY_PROFILE`  | Pulumi sets `edge` (plain_text)                                |
| `CLAWQL_IDP_PROXY_ORIGIN` | Optional Shared+/IDP upstream (Pulumi `clawql:idpProxyOrigin`) |

**Secrets / vars:** `CLAWQL_BOOTSTRAP_TOKEN`, `STRIPE_WEBHOOK_SECRET`, optional `CLAWQL_IDP_PROXY_ORIGIN`, for organization checkouts `CLAWQL_CPC_PROVISION_URL` + `CLAWQL_CPC_PROVISION_TOKEN` (forward Checkout to Node `provisionOrg` — [customer-provisioning-core.md](../../../docs/payments/customer-provisioning-core.md)).

Per-tenant override: D1 `feature_flags.idp_proxy_origin` (wins over the Worker env binding).

## Endpoints

| Method | Path                                                                | Auth                     |
| ------ | ------------------------------------------------------------------- | ------------------------ |
| GET    | `/healthz`, `/status`                                               | none                     |
| GET    | `/tools`                                                            | none                     |
| POST   | `/search`, `/execute`, `/memory_ingest`, `/memory_recall`, `/cache` | Bearer                   |
| POST   | `/mcp`                                                              | Bearer for `tools/call`  |
| POST   | `/webhooks/stripe`                                                  | Stripe-Signature         |
| POST   | `/demo/session`, `/demo/pipeline`                                   | none (5‑min TTL sandbox) |

### Stripe webhook

On `checkout.session.completed`, the Worker upserts the D1 tenant, then `POST`s the session to Node CPC, which makes the organization. A checkout that asks for an organization needs `CLAWQL_CPC_PROVISION_URL` and `CLAWQL_CPC_PROVISION_TOKEN`; without them the delivery fails and Stripe retries.

- **Failures are never answered with 200.** Stripe sends the event again until it works. A delivery that is still running gets `409`.
- **Retries are safe.** D1 table `stripe_deliveries` has one row per event, or per checkout. The organization id is derived from the checkout id, so Node cannot make two.
- **To find payments that need attention:** `SELECT * FROM stripe_deliveries WHERE status <> 'done'`. Each failure is also logged as `stripe_delivery_failed` and added to `audit_log`.
- **No token is made or returned here.** Stripe stores webhook replies. An edge API token has to reach a customer another way; nothing does that yet.

**Policy:** unlimited MCP executions — no Worker-side execution meter.

**IDP tiers:** when Bearer resolves to `shared` / `dedicated` / `enterprise`, the Worker reverse-proxies to the resolved origin (or returns `503 upgrade_required`). Hop headers: `X-Correlation-Id`, `X-ClawQL-Tenant-Id`, `X-Forwarded-Proto`.

## Phase 2 checklist

- [x] Reverse-proxy Shared+ to K3s/EKS ingress
- [x] Pulumi `idpProxyOrigin` plain_text binding
- [x] Per-tenant `feature_flags.idp_proxy_origin`
- [ ] Operator: route live `gateway.clawql.app` → first customer ingress
- [ ] Teams→Shared upgrade + R2 vault continuity E2E

## Develop

```bash
cd infra/cloudflare/gateway
npm install
npm test
npm run build
npm run dev   # wrangler; configure real binding IDs in wrangler.toml
```

Pulumi deploy reads `dist/index.js` when `clawql:deployWorkerStub=true` (now the full gateway module).

```bash
pulumi config set clawql:idpProxyOrigin 'https://idp.example.com'   # Phase 2
```

See [hosted-live-bootstrap.md](../../../docs/deployment/hosted-live-bootstrap.md) and [gateway-fabric.md](../../../docs/deployment/gateway-fabric.md).
