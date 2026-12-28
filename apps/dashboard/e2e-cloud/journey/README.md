# Launch journey (T22)

Automated customer journey against the **production** console and gateway images.

Part 1 is not claimed as passing. Unrun steps stay `not_run`. Failed steps stay `fail`.

## Rules

- `CLAWQL_E2E_HARNESS`, `CLAWQL_MANAGED_AUTH_MOCK` and `CLAWQL_DESKTOP_MANAGED_FIXTURE` must be unset.
- `/api/e2e/*` must return 404.
- Only the model provider, GitHub, Google and the push service are faked.
- The runner containers (`runner`, `runner-member-b`, and `runner-member-c`) have **no published or exposed ports**. Pairing uses `https://console-tls` (or `https://console-tls-ha` in HA mode) because T09 refuses `http://` cloud addresses.
- Both `console` and `gateway` containers run as production UID `1000:1000` with non-world-writable permissions (`0750`) on `/data/clawql`.
- Until T48 is approved, sign-up uses the **internal** plan via the test-only CLI `scripts/ops/create-test-internal-org.mjs` (strictly refused in production and never exposed as an HTTP route) against the local Supabase Auth (`supabase/gotrue`) container in `compose/docker-compose.yml`. The journey does not invent a customer-facing free plan.
- A step is `pass` only when its assertions ran and succeeded. This suite never records a pass for a step it did not execute.

## CI

- Pull requests run only the guards and the boot check.
- Run the full journey by hand until Stage 1 is merged.
- This workflow has no `schedule` trigger until Stage 1 is merged.

## Stage 1 coverage (steps 1–21)

All 21 Stage 1 steps are implemented in `run.mjs`:

- Steps 1–6, 8–11, 15, 18, 19: org sign-up, keys, cloud chat, T24 data policy + page-2 PDF, MCP `memory_recall`, runner pairing/approval/rejection, 60s network cut, runner offline/online, runner disconnect lockout, org B cross-org isolation, T01 hosted lock, secret log scan, and local-only leak check.
- Step 7 (T42): rewind (`preview_revert_turn` + `revert_turn`), workspace file edit + read-back, interactive terminal (`pty_decide` -> `pty_create` -> `pty_input` -> `pty_read` -> `pty_close`), preview browser (`hosted_browser` decide/start/status/close), and pull request (`open_pull_request` + approval).
- Step 12 (T44): real image-only scanned PDF + real `.docx` Word file uploaded through `/api/managed/documents`, polled via `/api/managed/documents/jobs`, verified on the Documents page + scan page image endpoint, and answered with source citations. Set `CLAWQL_JOURNEY_DOCLING=1` when booting if testing with the isolated Docling container.
- Step 13 (T43): Member A uploads a `visibility: "private"` document; Member B cannot find it in chat, search, the Documents page (or original file route), or MCP `memory_recall`.
- Step 14 (T45): audit log failure injected directly on Postgres `clawql_audit_chain` (and file fallback); `allow-once` fails closed with the T45 error and runs nothing on the runner, while `reject-once` still succeeds and the chain verifies after restoration.
- Step 16: removing Member B immediately revokes their console session, API key, and paired runner (`runner-member-b`).
- Step 17: deleting Org A via `/org/delete` (WebAuthn challenge/assertion) followed by a full disk scan of console/gateway containers and a full Postgres scan across every table (including `bytea` columns) for Org A's PDF canary word; only canonical `kept_with_disclosure` audit stores are permitted.
- Step 20 (T31): boots `compose/docker-compose.ha.yml` (`console` + `console-2` and `gateway` + `gateway-2` behind Caddy `caddy-lb`), proves both console and gateway replicas serve traffic (`X-Journey-Upstream`), and replays steps 1–18.
- Step 21: executes a zero-downtime rolling deploy (`console` -> `console` + `console-v2` -> `console-v2` -> stop `console`) via Caddy reload while active turns (steps 3–8) run, verifying zero lost steps and intact session history.

## Run

```bash
bash apps/dashboard/e2e-cloud/journey/boot.sh
node apps/dashboard/e2e-cloud/journey/run.mjs
```

Boot check only:

```bash
CLAWQL_JOURNEY_BOOT_ONLY=1 node apps/dashboard/e2e-cloud/journey/run.mjs
```

Local identity provider: `boot.sh` starts a pinned `supabase/gotrue` container backed by the journey Postgres `auth` schema (proxied at `/auth/v1/*` on `http://127.0.0.1:29999`) with ephemeral runtime-minted HS256 keys saved to `results/.supabase-auth.env` (gitignored). Step 1 creates organizations on the `internal` plan via the test-only CLI `scripts/ops/create-test-internal-org.mjs` (refused in production), signs in through `POST /api/auth/login`, and enrolls a real P-256 WebAuthn passkey via `/api/managed/security-keys`.

Results: `apps/dashboard/e2e-cloud/journey/results/stage-1.json`.

Manual checklist for Daniel: [`docs/release/launch-journey-manual.md`](../../../../docs/release/launch-journey-manual.md). Leave every Result blank until that step has actually been run.
