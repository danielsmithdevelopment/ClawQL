# Staging environment (T30b)

Staging must mirror production topology with **separate** Postgres, Vault, Supabase sign-in, and Stripe test mode. Never copy production customer data into staging.

## Required configuration

- `CLAWQL_CONSOLE_SURFACE=managed`, `CLAWQL_MANAGED_MULTI_TENANT=1`
- Dedicated `CLAWQL_STATE_DATABASE_URL` and `CLAWQL_PENDING_DATABASE_URL`
- `CLAWQL_CONSOLE_ORIGIN` and `CLAWQL_PASSKEY_RP_ID` for the staging host
- NATS over TLS with credentials (no `CLAWQL_NATS_ALLOW_INSECURE`)
- Stripe test keys and webhook endpoint pointed at staging

## Deploy flow

Use `.github/workflows/deploy-console.yml`: build and sign once, deploy to staging by image digest, run T22 Part 1 checks, then approve the `production` environment to promote the **same digest**.
