# Identity provider login abuse ownership

**Status:** Operator ownership matrix — 2026-10-15

ClawQL is **not** a human password identity provider for the managed console. Login throttling and account lockout for humans are owned by the identity provider. ClawQL rate-limits **MCP OAuth / API** surfaces.

## Matrix

| Surface                                                                         | Who owns rate limit / lockout                                                             | ClawQL control                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud console / clawql.com human login (Supabase Auth)                          | **Supabase project** (Auth rate limits, email OTP, CAPTCHA) + **ClawQL** defense-in-depth | Configure Supabase dashboard limits; ClawQL enforces `(email, IP)` failed-login lockouts (default 5, invalid credentials only), high-threshold per-IP flood lockouts (default 50, avoiding office NAT lockouts), and bare-`email` progressive slow-down delay only (never hard-locking the owner from another IP), backed by shared Postgres `clawql_rate_limits` (`apps/dashboard/src/lib/managed/rate-limit.ts` + `packages/clawql-auth/src/abuse-protection.ts`)         |
| Self-serve sign-up & checkout (`POST /payments/checkout/session`, `apps/www`)   | **Supabase project** + **ClawQL**                                                         | Disposable/throwaway email domain blocking (`packages/clawql-auth/src/abuse-protection.ts`), plus-tag-normalized base-email & trusted-IP sign-up window caps (`CLAWQL_SIGNUP_MAX_PER_EMAIL_PER_HOUR`, `CLAWQL_SIGNUP_MAX_PER_IP_PER_HOUR`)                                                                                                                                                                                                                                  |
| Team invitations (`POST /api/managed/team`)                                     | **ClawQL**                                                                                | Per-user + trusted-IP token bucket (`team-invite`), disposable-domain blocking, plan-seat-derived pending invite cap (`max(25, seatLimit)` or `CLAWQL_TEAM_INVITE_MAX_PENDING`), and org rolling hourly burst cap (`CLAWQL_TEAM_INVITE_ORG_MAX_PER_HOUR`, default 50) in `packages/clawql-payments/src/credits/team-invites.ts`                                                                                                                                             |
| Enterprise SSO (Okta / Entra / Keycloak)                                        | **Customer identity provider** policies                                                   | Org SSO domain + SCIM offboard → key revoke                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Managed console sensitive routes (export / delete / passkeys / team / keys / …) | **ClawQL**                                                                                | In-process token bucket per user + IP — `apps/dashboard/src/lib/managed/rate-limit.ts` (HTTP 429 `code: rate_limited`). Client IP only from explicit `CLAWQL_CLIENT_IP_SOURCE` (`none` \| `cloudflare` \| `vercel` \| `xff:<N>` \| `real-ip`; default **`none`** → IP limit skipped, per-user only). Production console behind Cloudflare: **`CLAWQL_CLIENT_IP_SOURCE=cloudflare`**. Bucket map LRU-capped by `CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS` (default **10_000**). |
| MCP OAuth authorize / token                                                     | **ClawQL**                                                                                | `CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN` (default 120) in `packages/clawql-auth/src/inbound/oauth-rate-limit.ts`                                                                                                                                                                                                                                                                                                                                                               |
| Failed API keys and tokens on the gateway (`/mcp`)                              | **ClawQL**                                                                                | See [Failed tokens on the gateway](#failed-tokens-on-the-gateway)                                                                                                                                                                                                                                                                                                                                                                                                           |
| Stripe / webhook ingress                                                        | **ClawQL**                                                                                | Per-route limiters on MCP HTTP                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| PhoneApprove mobile sign-in                                                     | Same as console identity provider                                                         | Mobile does not implement a parallel password store                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Failed tokens on the gateway

The gateway checks every token, and answers **429** with `Retry-After` instead of 401 when too many have failed:

| Setting                                     | Default | Counts                                                                                      |
| ------------------------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN`         | 120     | failed tokens per client address                                                            |
| `CLAWQL_AUTH_FAILURE_LIMIT_OVERALL_PER_MIN` | 3000    | failed tokens over all addresses. One address stops at its own limit and cannot use this up |

- A valid token is never refused by these limits, also not from an address that is over its limit. Many customers can share one address.
- A token that was genuine until it expired or was revoked gets **401** and does not count, also while its address is over the limit. Clients sign in again on 401. This is known only after the signature, or the secret of the key, was checked. When keys are kept per company, a revoked API key is no longer in the index and counts as a failed one.
- Requests without any token always get 401, so OAuth clients still find the sign-in information.
- With `CLAWQL_STATE_DATABASE_URL`, `CLAWQL_STATE_SYSTEM_DATABASE_URL` and `CLAWQL_RATE_LIMIT_HMAC_SECRET`, all gateways count together. They exchange counts once per second, so together they can let through a little more than the limit. Without these settings, each gateway counts alone.
- `clawql_auth_failures_limited_total{limit="client"|"overall"}` counts the 429 answers. In the sign-in audit log, one `AUTH_FAILURES_LIMITED` entry per minute has their number and the number of addresses, and never an address. `genuine` in that entry counts expired and revoked tokens above the same numbers. They were answered with 401, only without an entry of their own.
- gRPC calls are not limited here.

### Which address is counted

| Setup                                          | `CLAWQL_CLIENT_IP_SOURCE`       | Counted address                                             |
| ---------------------------------------------- | ------------------------------- | ----------------------------------------------------------- |
| Hosted chart, behind Cloudflare and an ingress | `cloudflare` (set by the chart) | the visitor, from `CF-Connecting-IP`, which Cloudflare sets |
| Self-hosted chart with an ingress              | not set                         | **the ingress. All clients share one limit**                |
| Self-hosted chart with an ingress              | `xff:1` (set it in `extraEnv`)  | the client that connected to the ingress                    |
| No proxy in front                              | not set                         | the connecting client                                       |

All other address headers are ignored, whatever a client writes into them.

**The ingress must accept connections only from Cloudflare when the setting is `cloudflare`.** The gateway cannot see whether a request really came through Cloudflare. Whoever reaches the ingress directly can write any `CF-Connecting-IP`, and so get around the limit per address or use up that of somebody else. This is true for every limit that uses this setting. Use [Authenticated Origin Pulls](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/) or a Cloudflare Tunnel. The chart does not set this up.

If a Cloudflare Worker in another zone forwards requests to the gateway, Cloudflare sends the same `CF-Connecting-IP` for all of them.

## Operator checklist (before production)

1. Enable Supabase Auth rate limits / CAPTCHA if password or magic-link is offered.
2. For SSO-only orgs, disable password signup and require identity provider MFA.
3. Confirm SCIM offboard revokes API keys (`packages/clawql-auth` offboard).
4. Set MCP OAuth rate limit appropriate to traffic; monitor 429s.
5. Confirm managed console sensitive-route budgets (`CLAWQL_CONSOLE_RATE_LIMIT_*` / multiplier) match expected admin traffic; monitor 429 `rate_limited`.
6. Set `CLAWQL_CLIENT_IP_SOURCE` explicitly — default `none` does not trust any forwarded-IP header. **Production (Cloudflare in front of the managed console): `CLAWQL_CLIENT_IP_SOURCE=cloudflare`.** Alternatives: `vercel`, `real-ip`, or `xff:<N>` (N trusted proxies; hop index `len - N`, unknown when fewer hops). Keep `CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS` at a sane cap (default 10_000).
7. Set **`CLAWQL_CONSOLE_ORIGIN`** to the public console origin (e.g. `https://cloud.clawql.com`). Team invite accept links are built **only** from this value outside development — request `Host` / URL origin are ignored in production (anti-phishing). Missing `CLAWQL_CONSOLE_ORIGIN` fails closed outside development.
8. Never set `CLAWQL_ALLOW_NO_ENFORCEMENT=1` to “fix” login issues — unrelated.

## Managed console error monitoring (OTel)

Dashboard server errors emit structured JSON on stderr and, when enabled, OTLP exception spans:

- `CLAWQL_ENABLE_OTEL_TRACING=1`
- `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`
- optional `OTEL_SERVICE_NAME` / `CLAWQL_OTEL_SERVICE_NAME` (default `clawql-dashboard`)

See `apps/dashboard/src/lib/managed/error-capture.ts` and `apps/dashboard/src/instrumentation.ts` (`onRequestError`). Capture is fail-open.

## Related

- Supabase managed signup: `docs/specs/auth/supabase-managed-signup-v0.1.md`
- OIDC step-up out-of-scope note: `docs/security/clawql-auth-oidc-stepup.md`
- Support impersonation (admin view-as, not password login): `docs/security/support-impersonation.md`
