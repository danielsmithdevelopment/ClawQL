# DNS, T41 redirects, TLS certificates, and Cloudflare streaming (`ontologiql.com`)

**Task:** T30b step 4 + T41 DNS cutover.  
**Scripts:** [`scripts/deploy/configure-ontologiql-dns-cloudflare.sh`](../../scripts/deploy/configure-ontologiql-dns-cloudflare.sh) · [`scripts/deploy/verify-ontologiql-edge.sh`](../../scripts/deploy/verify-ontologiql-edge.sh)

## 1. Hostnames and DNS records (`ontologiql.com`)

Keep DNS TTL low (`300` seconds when DNS-only, `1` Auto when Cloudflare-proxied) during cutover, and always write a DNS snapshot (`--snapshot`) before applying changes so rollback is one command.

| Hostname                 | Type                | Target                              | Proxy   | Purpose                               |
| ------------------------ | ------------------- | ----------------------------------- | ------- | ------------------------------------- |
| `ontologiql.com`         | `CNAME` (flattened) | `<landing-pages-project>.pages.dev` | Proxied | Public marketing site                 |
| `www.ontologiql.com`     | `CNAME`             | `<landing-pages-project>.pages.dev` | Proxied | Public marketing site (`www`)         |
| `docs.ontologiql.com`    | `CNAME`             | `<docs-pages-project>.pages.dev`    | Proxied | Documentation site                    |
| `cloud.ontologiql.com`   | `CNAME` or `A`      | Production Kubernetes Ingress LB    | Proxied | Hosted Ontologiql console and gateway |
| `staging.ontologiql.com` | `CNAME` or `A`      | Staging Kubernetes Ingress LB       | Proxied | Hosted staging console and gateway    |

### Email DNS records (`ontologiql.com`, T34)

Before opening sign-up on `ontologiql.com`, verify transactional email DNS records are present on the `ontologiql.com` zone for the configured email provider (`packages/clawql-payments/src/credits/invite-email.ts`):

- **SPF** `TXT` on `ontologiql.com` authorizing the email sender.
- **DKIM** `TXT` / `CNAME` selector records from the email provider.
- **DMARC** `TXT` on `_dmarc.ontologiql.com` (`v=DMARC1; p=quarantine;` or `p=reject;` once verified).

## 2. Redirects from old `clawql.com` addresses (T41)

Keep the `clawql.com` Cloudflare zone active for redirects:

| Old address                                                    | Behavior                                                                                             | Mechanism                                                                                                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `https://clawql.com/<path>?<q>`                                | `308` permanent redirect to `https://ontologiql.com/<path>?<q>`                                      | Cloudflare `http_request_dynamic_redirect` ruleset on `clawql.com`                                                                               |
| `https://www.clawql.com/<path>?<q>`                            | `308` permanent redirect to `https://ontologiql.com/<path>?<q>`                                      | Cloudflare `http_request_dynamic_redirect` ruleset on `clawql.com`                                                                               |
| `https://docs.clawql.com/<path>?<q>`                           | `308` permanent redirect to `https://docs.ontologiql.com/<path>?<q>`                                 | Cloudflare `http_request_dynamic_redirect` ruleset on `clawql.com`                                                                               |
| `https://cloud.clawql.com/<known-console-page>`                | `308` permanent redirect to `https://cloud.ontologiql.com/<page>`                                    | Console middleware `legacyCloudHostResponse()` (`apps/dashboard/src/lib/managed/legacy-cloud-host.ts`)                                           |
| `https://cloud.clawql.com/api/*`, `/mcp`, `/v1/*`, `/events/*` | **`410 Gone`** with `x-ontologiql-origin: https://cloud.ontologiql.com` and **no `Location` header** | Console middleware `legacyCloudHostResponse()` — **never redirect API or MCP paths** so keys and Bearer tokens are never sent through a redirect |

Because `apps/dashboard/src/middleware.ts` executes `legacyCloudHostResponse()` before `apiHostAllowed`, route `cloud.clawql.com` DNS to the same production console Ingress origin and include `cloud.clawql.com` in `dashboard.ingress.hosts` and the Ingress TLS certificate. Do **not** add a blanket Cloudflare redirect rule for `cloud.clawql.com/*`, because that would redirect `/api/*` and `/mcp` instead of returning `410`.

## 3. TLS certificates

### Cloudflare edge (both `ontologiql.com` and `clawql.com`)

`configure-ontologiql-dns-cloudflare.sh` enforces:

- **SSL/TLS encryption mode:** `strict` (Full (strict))
- **Always Use HTTPS:** `on`
- **Minimum TLS version:** `1.2`
- **TLS 1.3:** `on`
- **Automatic HTTPS Rewrites:** `on`
- **WebSockets:** `on` (required for terminal/preview WebSocket flows)

### Origin Ingress TLS (Kubernetes cluster)

Because Cloudflare SSL mode is **Full (strict)**, the Kubernetes Ingress terminating `cloud.ontologiql.com`, `cloud.clawql.com`, and `staging.ontologiql.com` must serve a trusted certificate:

1. **Option A — cert-manager (Let's Encrypt):** Configure a `ClusterIssuer` (DNS-01 via Cloudflare API token or HTTP-01) and annotate `dashboard.ingress.annotations` with `cert-manager.io/cluster-issuer: letsencrypt-prod`.
2. **Option B — Cloudflare Origin CA:** Issue a Cloudflare Origin CA certificate covering `cloud.ontologiql.com, cloud.clawql.com` (production) and `staging.ontologiql.com` (staging), then store it as a Kubernetes TLS secret:

```bash
kubectl -n clawql create secret tls ontologiql-cloud-tls \
  --cert=/path/to/origin-cert.pem \
  --key=/path/to/origin-key.pem \
  --dry-run=client -o yaml | kubectl apply -f -
```

Reference `secretName: ontologiql-cloud-tls` in `dashboard.ingress.tls` in the environment Helm overlay.

## 4. Cloudflare and Ingress settings for long polls and SSE streaming

Shipped runtime behavior that the edge and Ingress must preserve:

- **Agent Chat SSE (`apps/dashboard/src/app/api/managed/agent-chat/stream/route.ts`):** sends `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, and a `: keepalive\n\n` SSE comment every **15 seconds** (`COMMENT_MS = 15_000`).
- **Runner long polls & graceful drain (`manifests/charts/clawql-mcp/values.yaml`):** runner channel long polls wait up to **25 seconds**, and console pods set `dashboard.terminationGracePeriodSeconds: 120` so in-flight polls and streams finish cleanly during a rollout.

### Cloudflare zone rules (configured by `configure-ontologiql-dns-cloudflare.sh`)

- **Cache bypass (`http_request_cache_settings`):** `cache: false` for `cloud.ontologiql.com` and `staging.ontologiql.com` so SSE streams and long polls are never cached or buffered at the edge.
- **Disable HTML/response rewriters (`http_config_settings`):** disables `email_obfuscation`, `rocket_loader`, `polish`, and `autominify` (`html`, `css`, `js`) on `cloud.ontologiql.com` and `staging.ontologiql.com` so Cloudflare does not buffer chunks to rewrite bodies.
- **WebSockets:** `websockets: on`.
- **Idle timeout and response buffering:** Cloudflare's default proxy read timeout is **100 seconds** on Free/Pro/Business plans; the shipped 15s SSE `: keepalive` comments and 25s runner long-poll window keep connections active well inside 100s. On Cloudflare Enterprise zones, also pass `CLOUDFLARE_ENTERPRISE_STREAMING=1` (`CLOUDFLARE_PROXY_READ_TIMEOUT=180`) to explicitly set `response_buffering=off` and raise `proxy_read_timeout` to 180s.

### Origin Ingress annotations (NGINX Ingress Controller)

Include these annotations under `dashboard.ingress.annotations` in both staging and production Helm overlays so the cluster Ingress never buffers SSE chunks or cuts off long polls prematurely:

```yaml
dashboard:
  ingress:
    enabled: true
    className: nginx
    annotations:
      nginx.ingress.kubernetes.io/proxy-buffering: "off"
      nginx.ingress.kubernetes.io/proxy-request-buffering: "off"
      nginx.ingress.kubernetes.io/proxy-read-timeout: "180"
      nginx.ingress.kubernetes.io/proxy-send-timeout: "180"
      nginx.ingress.kubernetes.io/proxy-http-version: "1.1"
      nginx.ingress.kubernetes.io/upstream-keepalive-timeout: "180"
      nginx.ingress.kubernetes.io/ssl-redirect: "true"
    hosts:
      - host: cloud.ontologiql.com
        paths:
          - path: /
            pathType: Prefix
      # Required for T41 middleware 308 (pages) and 410 (API/MCP) without redirect:
      - host: cloud.clawql.com
        paths:
          - path: /
            pathType: Prefix
    tls:
      - secretName: ontologiql-cloud-tls
        hosts:
          - cloud.ontologiql.com
          - cloud.clawql.com
```

## 5. Apply, verify, and rollback commands

The commands below use `--skip-redirects`. Without it, the script also turns on the `clawql.com` and `docs.clawql.com` redirects. Those must wait until [#1925](https://github.com/danielsmithdevelopment/ClawQL/pull/1925) is merged and deployed: see [Step 7 of go-live day](./go-live-day.md#step-7--redirect-clawqlcom-and-docsclawqlcom-later-not-on-go-live-day). `cloud.clawql.com` is still pointed at the new console.

### Dry-run first (read-only)

```bash
export CLOUDFLARE_API_TOKEN="<zone-dns-settings-rulesets-token>"
export ONTOLOGIQL_CLOUD_ORIGIN_TARGET="<prod-ingress-lb-host-or-ip>"
export ONTOLOGIQL_CLOUD_RECORD_TYPE="CNAME"          # or A
export ONTOLOGIQL_STAGING_ORIGIN_TARGET="<staging-ingress-lb-host-or-ip>"
export ONTOLOGIQL_STAGING_RECORD_TYPE="CNAME"        # or A

bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh --dry-run --skip-redirects
```

### Snapshot + Apply (Daniel only for production DNS cutover)

`--apply` **requires** `--snapshot <file>` (it refuses to run without one). Before mutating Cloudflare, the script captures all existing DNS records (by exact Cloudflare record ID), existing Cloudflare cache/config/redirect rulesets, and existing TLS/SSL/WebSockets settings into the snapshot file, then merges only Ontologiql-managed rules (`ontologiql_managed_*` / `[ontologiql-managed:*]`) so all pre-existing custom Cloudflare rules stay untouched.

```bash
mkdir -p /tmp/ontologiql-dns-backups
bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh \
  --apply \
  --snapshot "/tmp/ontologiql-dns-backups/pre-cutover-$(date -u +%Y%m%dT%H%M%SZ).json" \
  --skip-redirects
```

### Verify DNS, TLS, health, `/api/e2e/*` 404, and T41 redirects

```bash
# Staging only:
bash scripts/deploy/verify-ontologiql-edge.sh --staging-only

# Production, before the redirects are on:
bash scripts/deploy/verify-ontologiql-edge.sh --skip-redirects

# Production, after go-live Step 7 turned the redirects on:
bash scripts/deploy/verify-ontologiql-edge.sh
```

### Undo DNS cutover (restore DNS records, rulesets, and TLS settings)

```bash
bash scripts/deploy/configure-ontologiql-dns-cloudflare.sh \
  --rollback /tmp/ontologiql-dns-backups/pre-cutover-<timestamp>.json
```

`--rollback` reverts **only** what this script changed: it deletes newly created DNS records by exact record ID, restores DNS records modified or deleted by this script, removes this script's managed Cloudflare rules (preserving pre-existing and later-added custom rules), and restores modified TLS/SSL/WebSockets settings. Any unrelated DNS changes made after `--apply` (such as newly added email SPF/DKIM/DMARC/MX records or external edits) are listed as differences and left untouched.

## 6. Accept only Cloudflare at the Ingress

The hosted console and gateway read the visitor's address from `CF-Connecting-IP` (`dashboard.managed.clientIpSource: cloudflare`). Cloudflare always sets this header itself. But whoever knows the address of the Ingress can connect to it directly and write any address into the header. The limits per address, for sign-in and for failed tokens, can then be avoided, or used up for somebody else.

The pods cannot tell the difference, because every request reaches them from the Ingress. So the Ingress has to refuse these connections.

### Address list in the chart

```yaml
dashboard:
  managed:
    cloudflareIngress:
      allowlist: true # default: false
```

The console and gateway Ingress then answer **403** to every connection that does not come from an address in [`files/cloudflare-ip-ranges.txt`](../../manifests/charts/clawql-mcp/files/cloudflare-ip-ranges.txt), whatever its headers say. The chart refuses to render when the setting would protect nothing: outside the hosted profile, or with another Ingress controller than ingress-nginx.

**It is off, because it needs settings that this chart does not control.** Check these on the cluster first:

1. **The Ingress controller sees the real address of each connection.** The Service of ingress-nginx needs `externalTrafficPolicy: Local`, or PROXY protocol on both the load balancer and the controller. Otherwise every connection seems to come from a cluster node, and **all visitors get 403**.

   ```bash
   kubectl -n ingress-nginx get service ingress-nginx-controller -o jsonpath='{.spec.externalTrafficPolicy}{"\n"}'
   kubectl -n ingress-nginx logs deployment/ingress-nginx-controller --tail=20   # each line starts with the address
   ```

   For requests through Cloudflare, the lines must start with an address from the list.

2. **The controller does not trust forwarded headers.** `use-forwarded-headers` and `enable-real-ip` must not be `true` in its ConfigMap. The controller would then take the address from `X-Forwarded-For`: real visitors get 403, and a direct request that writes a Cloudflare address there gets in.

   ```bash
   kubectl -n ingress-nginx get configmap ingress-nginx-controller -o yaml
   ```

3. **All hostnames of the Ingress are proxied** (orange cloud) in Cloudflare.

Turn it on for staging first. Afterwards, a direct request must get 403 and the public address must still work:

```bash
curl -sk -o /dev/null -w '%{http_code}\n' --resolve staging.ontologiql.com:443:<ingress-ip> https://staging.ontologiql.com/api/healthz   # 403
curl -s  -o /dev/null -w '%{http_code}\n' https://staging.ontologiql.com/api/healthz                                                    # 200
```

To undo it, set `allowlist: false` and upgrade the release again.

**What the list cannot do.** It proves that a connection comes from Cloudflare, not that it comes from our zone. Other Cloudflare customers use the same addresses, and a Worker of theirs that calls the Ingress directly [can set `CF-Connecting-IP` itself](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests). Only Authenticated Origin Pulls with our own certificate closes that gap. The list is a second layer next to it.

A firewall rule in front of the load balancer that allows only these addresses on ports 80 and 443 does the same one step earlier. It is set up at the cloud provider, not in this chart.

### Keep the list current

Cloudflare publishes the list at `https://api.cloudflare.com/client/v4/ips`, changes it rarely, and [adds new addresses there before using them](https://developers.cloudflare.com/fundamentals/concepts/cloudflare-ip-addresses/). An old list refuses visitors who arrive through a new address.

```bash
scripts/kubernetes/cloudflare-ip-ranges.sh           # exits 1 and shows the difference
scripts/kubernetes/cloudflare-ip-ranges.sh --write   # updates the file, then upgrade the release
```

The script needs no Cloudflare account. Run it before each hosted deployment, and at least once a month while the list is on. Nothing runs it automatically yet.
