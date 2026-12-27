# Identity provider login abuse ownership

**Status:** Operator ownership matrix — 2026-10-15

ClawQL is **not** a human password identity provider for the managed console. Login throttling and account lockout for humans are owned by the identity provider. ClawQL rate-limits **MCP OAuth / API** surfaces.

## Matrix

| Surface                                                                         | Who owns rate limit / lockout                                                             | ClawQL control                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud console / clawql.com human login (Supabase Auth)                          | **Supabase project** (Auth rate limits, email OTP, CAPTCHA) + **ClawQL** defense-in-depth | Configure Supabase dashboard limits; ClawQL also enforces per-email + trusted-IP limits and progressive failed-password backoff on `/api/auth/login`, `/api/auth/magic`, and `/api/auth/reset` (`apps/dashboard/src/lib/managed/rate-limit.ts` + `packages/clawql-auth/src/abuse-protection.ts`)                                                                                                                                                                            |
| Self-serve sign-up & checkout (`POST /payments/checkout/session`, `apps/www`)   | **Supabase project** + **ClawQL**                                                         | Disposable/throwaway email domain blocking (`packages/clawql-auth/src/abuse-protection.ts`), plus-tag-normalized base-email & trusted-IP sign-up window caps (`CLAWQL_SIGNUP_MAX_PER_EMAIL_PER_HOUR`, `CLAWQL_SIGNUP_MAX_PER_IP_PER_HOUR`)                                                                                                                                                                                                                                  |
| Team invitations (`POST /api/managed/team`)                                     | **ClawQL**                                                                                | Per-user + trusted-IP token bucket (`team-invite`), disposable-domain blocking, org pending invite cap (`CLAWQL_TEAM_INVITE_MAX_PENDING`, default 25), and org rolling hourly burst cap (`CLAWQL_TEAM_INVITE_ORG_MAX_PER_HOUR`, default 50) in `packages/clawql-payments/src/credits/team-invites.ts`                                                                                                                                                                       |
| Enterprise SSO (Okta / Entra / Keycloak)                                        | **Customer identity provider** policies                                                   | Org SSO domain + SCIM offboard → key revoke                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Managed console sensitive routes (export / delete / passkeys / team / keys / …) | **ClawQL**                                                                                | In-process token bucket per user + IP — `apps/dashboard/src/lib/managed/rate-limit.ts` (HTTP 429 `code: rate_limited`). Client IP only from explicit `CLAWQL_CLIENT_IP_SOURCE` (`none` \| `cloudflare` \| `vercel` \| `xff:<N>` \| `real-ip`; default **`none`** → IP limit skipped, per-user only). Production console behind Cloudflare: **`CLAWQL_CLIENT_IP_SOURCE=cloudflare`**. Bucket map LRU-capped by `CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS` (default **10_000**). |
| MCP OAuth authorize / token                                                     | **ClawQL**                                                                                | `CLAWQL_MCP_OAUTH_RATE_LIMIT_PER_MIN` (default 120) in `packages/clawql-auth/src/inbound/oauth-rate-limit.ts`                                                                                                                                                                                                                                                                                                                                                               |
| Stripe / webhook ingress                                                        | **ClawQL**                                                                                | Per-route limiters on MCP HTTP                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| PhoneApprove mobile sign-in                                                     | Same as console identity provider                                                         | Mobile does not implement a parallel password store                                                                                                                                                                                                                                                                                                                                                                                                                         |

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
