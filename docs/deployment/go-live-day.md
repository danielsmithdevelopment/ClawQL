# Go-live day

Hosted gateway startup needs NATS. Set `NATS_URL` or `CLAWQL_NATS_URL` to a `tls://` or `wss://` address, and set NATS credentials with `CLAWQL_NATS_USER` and `CLAWQL_NATS_PASS`, or `CLAWQL_NATS_TOKEN`, or `CLAWQL_NATS_CREDS_FILE`. Do not set `CLAWQL_NATS_ALLOW_INSECURE` on a hosted deployment. That flag is only for the journey and staging compose stacks, which use a local `nats://` server with no login.
