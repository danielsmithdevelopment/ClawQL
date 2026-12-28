# Runbook: Sign-In Down

## Alerts Covered

- `ClawQLSignInDown` (`severity: critical`)

## Symptoms

- `clawql_signin_service_up == 0` or sustained `provider_error` / `unavailable` increments on `clawql_signin_failures_total`.
- Customers cannot sign in at `/login` (password, SSO, magic link, or passkey), or `/api/auth/login` returns `503` / `500` / elevated `401` due to identity provider outages.

## Immediate Triage (First 5 Minutes)

1. Check the independent Status Page (`/status.json`) and console health endpoints:
   ```bash
   curl -fsS https://cloud.ontologiql.com/api/k8s/health
   curl -fsS https://cloud.ontologiql.com/api/status
   ```
2. Check console pod health and recent auth error codes (no customer content):
   ```bash
   kubectl -n clawql get pods -l app.kubernetes.io/component=dashboard
   kubectl -n clawql logs -l app.kubernetes.io/component=dashboard --tail=100 | grep -E "auth|supabase|login|503"
   ```
3. Verify external identity provider (Supabase Auth) reachability from a console pod:
   ```bash
   kubectl -n clawql exec deploy/clawql-mcp-dashboard -- \
     node -e 'fetch(process.env.CLAWQL_SUPABASE_URL + "/auth/v1/health").then(r => console.log("status:", r.status))'
   ```
4. Verify required auth Secrets are mounted and non-empty (`supabaseUrl`, `supabaseAnonKey`, `supabaseJwtSecret`, `CLAWQL_CONSOLE_ORIGIN`, `CLAWQL_PASSKEY_RP_ID`).
5. Check Postgres connectivity (`CLAWQL_STATE_DATABASE_URL`) — device session records (`loadOrInitConsoleSessionsEffect`) and rate limits depend on Postgres.

## Mitigation and Recovery

- **Case A: Identity provider (Supabase Auth) outage or latency spike**
  1. Confirm on the Supabase status page.
  2. Post an incident update on the independent Status Page under **Console**.
  3. Keep existing session cookies valid; do not rotate `CLAWQL_SUPABASE_JWT_SECRET` during an upstream outage.
  4. Once Supabase recovers, verify `GET /auth/v1/health` returns `200` and test a sign-in with the synthetic staging/ops test account.
- **Case B: Misconfigured secret or recent deploy regression**
  1. Inspect recent secret or Helm revision changes:
     ```bash
     helm -n clawql history clawql-mcp
     ```
  2. If a deploy or secret rotation broke `CLAWQL_SUPABASE_JWT_SECRET`, `CLAWQL_SUPABASE_ANON_KEY`, or `CLAWQL_CONSOLE_ORIGIN` / CSRF origin checks, follow [`docs/runbooks/bad-deploy.md`](./bad-deploy.md) to roll back immediately.
- **Case C: Rate limiter saturation or false IP attribution**
  1. Verify `CLAWQL_CLIENT_IP_SOURCE` (`cloudflare` in hosted production) matches the edge proxy so all users do not collide on a single NAT IP bucket.
  2. Check `clawql_rate_limits` row counts in Postgres.

## Verification

1. Confirm `clawql_signin_service_up == 1` on `/api/metrics`.
2. Confirm a real sign-in + `/api/auth/session` check succeeds on both console replicas.
3. Confirm `ClawQLSignInDown` resolves in Alertmanager and update the Status Page to **Operational**.

## Post-Incident Follow-Up

- Record root cause, duration, and affected auth methods (password / SSO / magic link / passkey) without copying user emails or tokens into the postmortem.
