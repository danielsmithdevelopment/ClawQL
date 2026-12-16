# ClawQL Cloud behavioral test plan

Dec 14, 2026 @Daniel

Every action a customer can take in ClawQL Cloud, written as a test with an expected result and the evidence that proves it. A launch passes only when every Launch row passes on the production build.

## How to run

Run every test against the production build of the console and gateway, on a staging deployment with the same settings as production, using brand-new orgs.

- **Environment:** production images, `CLAWQL_E2E_HARNESS` unset, `NODE_ENV=production`, Stripe in test mode, a real Supabase project, Postgres for WORM and the pending store, and a HashiCorp Vault dev cluster.
- **Test orgs:** Org A (billing admin Ana plus member Max), Org B (billing admin Bo). Org B exists to prove nothing crosses between orgs.
- **Evidence:** every row needs proof a reviewer can check later: a screenshot, an HTTP status and body, an audit entry ID, a log line or a database row. Store evidence under the test ID.
- **Pass rule:** a row passes only when the expected result happens and the evidence shows it. A step blocked by a Coming soon control is a fail for any Launch row.
- **When column:** Launch = must pass before go-live. Later = tracked, not blocking.
- **Audit check:** unless a row says otherwise, every action that changes something must also produce exactly one matching audit entry with the right actor, org and outcome.

The test IDs are stable; reference them in PRs and bug reports. Status tracking is easiest in a companion Sheet keyed by these IDs.

## Sign-up, sign-in and sessions

| ID      | Action                                                        | Expected result                                                                | Evidence                                                     | When   |
| ------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------ | ------ |
| AUTH-01 | Pick each tier on /pricing and start sign-up                  | Checkout opens for the tier picked, not always Pro                             | Stripe Checkout session line item per tier                   | Launch |
| AUTH-02 | Complete Stripe test checkout                                 | Lands signed in at the console with a new org; user is billing admin           | Screenshot of Home; org record; ORG\_PROVISIONED audit entry | Launch |
| AUTH-03 | Cancel checkout                                               | Returns to pricing; no org or user created                                     | No new org row; no Stripe customer                           | Launch |
| AUTH-04 | Sign in with email magic link                                 | Signed in; lands on the requested page                                         | Session cookie set httpOnly, Secure                          | Launch |
| AUTH-05 | Sign in with password, then wrong password 10 times           | Success, then lockout or slowdown per the IdP settings                         | IdP logs; 429 or lockout message                             | Launch |
| AUTH-06 | Password reset                                                | Email arrives; link works once; old password stops working                     | Email; second use of the link fails                          | Launch |
| AUTH-07 | Open any console page signed out                              | Redirect to sign-in, then back to that page after sign-in                      | Redirect chain                                               | Launch |
| AUTH-08 | Sign-in with `next=//evil.com`, `/\evil.com`, full URLs       | Always lands on a console page, never off-site                                 | Final URL for each                                           | Launch |
| AUTH-09 | Call any /api/managed route without a session                 | 401, no data                                                                   | Response                                                     | Launch |
| AUTH-10 | Sign out with POST                                            | Session revoked at Supabase; refresh token unusable; back button shows sign-in | Supabase session gone; reused refresh token fails            | Launch |
| AUTH-11 | GET /logout, or POST from another origin                      | 405 or redirect; no sign-out from a cross-site request                         | Response; session still valid                                | Launch |
| AUTH-12 | Let the access token expire, keep using the console           | Token refreshes silently, or a clean redirect to sign-in                       | No error pages                                               | Launch |
| AUTH-13 | Sign in on two devices, list sessions in Profile              | Both listed with device and last-seen time                                     | Screenshot                                                   | Launch |
| AUTH-14 | End the other session from Profile                            | Other device gets 401 on its next request                                      | Response on device 2; audit entry                            | Launch |
| AUTH-15 | End all other sessions                                        | Every other session dies; current one stays                                    | Responses                                                    | Launch |
| AUTH-16 | Fresh-sign-in gate: export or delete 6+ minutes after sign-in | Asked to sign in again; works right after                                      | Response before and after                                    | Launch |
| AUTH-17 | Sign in as a user with no org                                 | Clear onboarding or error, never a blank or crashed page                       | Screenshot                                                   | Launch |
| AUTH-18 | SSO / SAML sign-in for a sales-assisted org                   | Works end to end or is clearly sales-only                                      | Screenshot                                                   | Later  |

## Passkeys

| ID    | Action                                                     | Expected result                                                                    | Evidence                      | When   |
| ----- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------- | ------ |
| PK-01 | Register a first passkey in Profile                        | Key listed; audit entry                                                            | Screenshot; audit ID          | Launch |
| PK-02 | Register a second passkey                                  | Requires the first key; both listed                                                | Assertion prompt; list        | Launch |
| PK-03 | Register with an invalid or replayed attestation           | Refused; nothing stored                                                            | 4xx response                  | Launch |
| PK-04 | Revoke a key using the other key                           | Revoked key can no longer approve                                                  | Approve attempt fails with it | Launch |
| PK-05 | Revoke a key using fresh sign-in instead of a key          | Works within 5 minutes of sign-in; refused after                                   | Responses                     | Launch |
| PK-06 | Try to revoke with an assertion from the key being revoked | Refused                                                                            | 4xx; audit of blocked attempt | Launch |
| PK-07 | Revoke down to one approver key                            | Refused with "Add a replacement key first"                                         | Message                       | Launch |
| PK-08 | Reuse a revoke challenge, or use it after 5 minutes        | Refused                                                                            | 4xx                           | Launch |
| PK-09 | Lost-all-passkeys recovery via support runbook             | Other admins notified; reset waits out the cancel window; user re-enrolls two keys | Emails; ticket; audit         | Launch |
| PK-10 | Cancel a recovery during the waiting period                | Reset does not happen                                                              | Audit; keys unchanged         | Launch |
| PK-11 | Rename a passkey                                           | Coming soon accepted, or works                                                     | Screenshot                    | Later  |

## Orgs, team invites and roles

| ID      | Action                                              | Expected result                                                         | Evidence                             | When   |
| ------- | --------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------ | ------ |
| TEAM-01 | Ana invites max@ as member                          | Email arrives with a working link; invite shows as pending              | Email; Team page; audit              | Launch |
| TEAM-02 | Max accepts while signed in as max@                 | Max joins Org A as member                                               | Team page; audit                     | Launch |
| TEAM-03 | Accept while signed in as a different email         | Refused: email mismatch                                                 | 4xx; invite still pending            | Launch |
| TEAM-04 | Use the same link twice                             | Second use refused                                                      | 4xx                                  | Launch |
| TEAM-05 | Accept after expiry (set a 1-minute TTL in staging) | Refused: expired                                                        | 4xx                                  | Launch |
| TEAM-06 | Ana revokes a pending invite, then the link is used | Refused: revoked                                                        | 4xx; audit                           | Launch |
| TEAM-07 | Max (member) tries to invite                        | Refused: billing admin only                                             | Disabled button; 403 from the API    | Launch |
| TEAM-08 | Invite with a role higher than the inviter's        | Refused                                                                 | 4xx                                  | Launch |
| TEAM-09 | Invite past the plan's seat limit                   | Refused with an upgrade message                                         | 4xx; message                         | Launch |
| TEAM-10 | Two admins invite at the same moment                | Both invites exist and both links work                                  | Store contents; both accepts         | Launch |
| TEAM-11 | Accept the same link from two tabs at once          | Exactly one membership created                                          | Member list                          | Launch |
| TEAM-12 | Invite email link host                              | Always the configured console origin, even with a forged Host header    | Email link                           | Launch |
| TEAM-13 | Change Max's role                                   | Role updates; cannot exceed Ana's role                                  | Team page; audit                     | Launch |
| TEAM-14 | Remove Max                                          | Max's API keys revoked, sessions ended, pending invites he sent revoked | Max's key and session get 401; audit | Launch |
| TEAM-15 | Remove or demote the last billing admin             | Refused                                                                 | 4xx                                  | Launch |
| TEAM-16 | An inviter loses admin rights                       | Their pending invites are revoked                                       | Invite list                          | Launch |
| TEAM-17 | User belongs to Org A and Org B; switch orgs        | Each page shows only the selected org's data                            | Screenshots                          | Launch |
| TEAM-18 | Edit approvers                                      | Coming soon accepted, or works                                          | Screenshot                           | Later  |

## Secrets in Vault and connections

Today the repo uses HashiCorp Vault only at the infrastructure level, through External Secrets in Kubernetes. Storing each org's connection credentials in Vault is a build item, not an existing feature; these tests define what it must do.

| ID     | Action                                                                        | Expected result                                                                                                                                           | Evidence                                                  | When   |
| ------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------ |
| VLT-01 | Gateway starts with Vault configured                                          | Authenticates to Vault (Kubernetes auth); refuses to start if Vault is required and unreachable                                                           | Boot log                                                  | Launch |
| VLT-02 | Ana adds a GitHub token in Connections                                        | Secret written to Vault under Org A's path; never written to disk or logs                                                                                 | Vault KV path; log scan                                   | Launch |
| VLT-03 | Read the connection back in the console                                       | Only the last 4 characters shown; full secret never returned to the browser                                                                               | API response                                              | Launch |
| VLT-04 | Agent lists GitHub repos through the gateway                                  | Call succeeds using the Vault secret                                                                                                                      | Tool result; audit                                        | Launch |
| VLT-05 | Same for Slack, Google Drive and one OAuth provider                           | Each call succeeds. Google Drive uses the Google Workspace MCP route, not Discovery REST                                                                  | Tool results; MCP request log                             | Launch |
| VLT-06 | OAuth connect flow                                                            | `state` tied to the session, PKCE used, redirect only to the console origin; tokens land in Vault                                                         | Network trace; Vault path                                 | Launch |
| VLT-07 | OAuth callback with wrong or reused `state`                                   | Refused; nothing stored                                                                                                                                   | 4xx                                                       | Launch |
| VLT-08 | OAuth access token expires                                                    | Refreshed on the server; call still succeeds                                                                                                              | Vault version bump; tool result                           | Launch |
| VLT-09 | Rotate the GitHub token                                                       | New Vault version; next call uses it; old one unused                                                                                                      | Vault metadata; tool result                               | Launch |
| VLT-10 | Revoke the token at GitHub, then call                                         | Clear failure in the tool result and on the connection's status                                                                                           | Status; audit                                             | Launch |
| VLT-11 | Remove the connection                                                         | Vault secret deleted (all versions destroyed); later calls fail                                                                                           | Vault read returns 404                                    | Launch |
| VLT-12 | Org B tries to read Org A's Vault path                                        | Denied by Vault policy                                                                                                                                    | Vault audit log                                           | Launch |
| VLT-13 | Add a connection as member Max                                                | Refused: billing admin only                                                                                                                               | 403                                                       | Launch |
| VLT-14 | Add or rotate 6+ minutes after sign-in                                        | Asked to sign in again                                                                                                                                    | Response                                                  | Launch |
| VLT-15 | Org export                                                                    | Contains connection names, never secrets                                                                                                                  | Export file scan                                          | Launch |
| VLT-16 | Org delete                                                                    | Org's Vault path destroyed; included in the deletion certificate                                                                                          | Vault 404; certificate                                    | Launch |
| VLT-17 | Vault sealed or down mid-call                                                 | Call fails closed with a clear error; no secret served from cache past its TTL                                                                            | Tool result; logs                                         | Launch |
| VLT-18 | Vault audit device enabled                                                    | Every secret read and write by ClawQL appears in Vault's audit log                                                                                        | Vault audit log                                           | Launch |
| VLT-19 | Agent proposes a new source over MCP                                          | Shows in Review; approval adds it; decline doesn't                                                                                                        | Review; Connections                                       | Launch |
| VLT-20 | Key groups and per-operation overrides                                        | Coming soon accepted, or works                                                                                                                            | Screenshot                                                | Later  |
| VLT-21 | Ingest from a connected Google Workspace source, then advance the staging TTL | Derived notes, embeddings and entity links expire and are gone from recall                                                                                | Recall result; store scan                                 | Launch |
| VLT-22 | Disconnect the Google connection                                              | Workspace-derived data is purged; erasure certificate and audit entry exist                                                                               | Certificate; audit ID; recall finds nothing               | Launch |
| VLT-23 | Save a Google OAuth client ID and secret, then connect Google                 | Google connect is refused until the org’s client is saved; connect then uses that org’s client; secret never returned; another org’s client is never used | API response; Vault path; client ID in the OAuth redirect | Launch |

## API keys, gateway and MCP clients

| ID    | Action                                                      | Expected result                                                               | Evidence                 | When   |
| ----- | ----------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------ | ------ |
| GW-01 | Create an API key with a name and scopes                    | Full key shown once; afterwards only its prefix                               | Screenshot; API response | Launch |
| GW-02 | Copy the gateway URL from Home or Connections               | Matches the org's gateway                                                     | URL                      | Launch |
| GW-03 | Connect ChatGPT to the gateway with the key                 | Tools list loads                                                              | ChatGPT screenshot       | Launch |
| GW-04 | Connect Claude and Cursor                                   | Tools list loads in each                                                      | Screenshots              | Launch |
| GW-05 | Run a read tool from each client                            | Result returned; audit entry names the client and tool                        | Results; audit           | Launch |
| GW-06 | Call a tool outside the key's scopes                        | Refused with a clear reason                                                   | Tool error; audit        | Launch |
| GW-07 | Call with no key, a wrong key, or Org B's key               | 401, no tools listed                                                          | Responses                | Launch |
| GW-08 | Revoke the key, then call                                   | 401 within seconds                                                            | Response; audit          | Launch |
| GW-09 | Key unused for 30+ days                                     | Flagged on Home                                                               | Screenshot               | Later  |
| GW-10 | Policy blocks a call (restricted folder)                    | Call refused; reason shown in activity                                        | Tool error; audit        | Launch |
| GW-11 | Burst of calls over the rate limit                          | 429 with retry info; normal again after                                       | Responses                | Launch |
| GW-12 | Gateway restart during a call                               | Client gets a clean error and reconnects; no duplicate side effects           | Logs; audit              | Launch |
| GW-13 | Status page                                                 | Shows console, gateway and billing webhooks; reflects a forced gateway outage | Screenshots              | Launch |
| GW-14 | Gateway decision sites, Automations, Skills, Sessions pages | Hidden from sidebar; direct URL shows Coming soon                             | Screenshots              | Later  |

## Inference

| ID     | Action                                                      | Expected result                                                  | Evidence                            | When   |
| ------ | ----------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------- | ------ |
| INF-01 | Set up an inference endpoint for Org A (model and provider) | Endpoint listed with its model; credentials stored in Vault      | Screenshot; Vault path              | Launch |
| INF-02 | Send prompt 1 to `/v1/chat/completions`                     | Valid answer                                                     | Request and response                | Launch |
| INF-03 | Send prompts 2 and 3 in the same conversation               | Answers use the earlier turns; the full conversation is shown    | Transcript                          | Launch |
| INF-04 | Same three prompts with streaming on                        | Tokens stream; final message matches                             | Stream capture                      | Launch |
| INF-05 | Usage page after the three calls                            | Exactly 3 calls; tokens in and out match the responses           | Screenshot; response `usage` fields | Launch |
| INF-06 | Spend on Usage and Home                                     | Cost of the 3 calls matches the price list; Home and Usage agree | Screenshots; calculation            | Launch |
| INF-07 | Audit after the three calls                                 | 3 entries with model, tokens, actor and key                      | Audit IDs                           | Launch |
| INF-08 | Stripe after the billing cycle (test clock)                 | Metered usage for the 3 calls on the invoice                     | Stripe invoice                      | Launch |
| INF-09 | Invalid model name, oversized prompt, provider timeout      | Clear errors; no charge; failures audited                        | Responses; usage unchanged          | Launch |
| INF-10 | Org B uses its own endpoint                                 | Org A's usage and spend unchanged                                | Both Usage pages                    | Launch |
| INF-11 | Monthly budget: spend passes it                             | Forecast and budget shown correctly; no hard stop promised       | Screenshot                          | Launch |
| INF-12 | Prompt containing a secret or tainted memory content        | Handled per IFC policy (blocked or labelled)                     | Result; audit                       | Launch |
| INF-13 | Remove the endpoint                                         | Calls fail cleanly; credentials removed from Vault               | Response; Vault 404                 | Launch |

## Memory

| ID     | Action                                                  | Expected result                                                                  | Evidence                        | When   |
| ------ | ------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------- | ------ |
| MEM-01 | Upload 3 documents in the console (PDF, Markdown, text) | All three appear in Memory with titles and dates                                 | Screenshot; audit               | Launch |
| MEM-02 | Ingest 2 documents through MCP `memory_ingest`          | Both appear alongside the uploads                                                | Screenshot                      | Launch |
| MEM-03 | Upload an unsupported type or an oversized file         | Refused with a clear message; nothing stored                                     | Message; store unchanged        | Launch |
| MEM-04 | Recall a fact found only in document 2                  | Answer cites document 2                                                          | Recall result                   | Launch |
| MEM-05 | Recall a question that needs two documents              | Answer combines both and cites both                                              | Recall result                   | Launch |
| MEM-06 | Recall something not in memory                          | Says nothing found; no made-up answer                                            | Recall result                   | Launch |
| MEM-07 | Search Memory in the console                            | Matching notes listed                                                            | Screenshot                      | Launch |
| MEM-08 | Edit a note's content, then recall                      | Recall returns the edited fact, not the old one                                  | Recall result; audit            | Launch |
| MEM-09 | Agent writes to memory where policy needs approval      | Write waits in Review; lands only after approval                                 | Review item; note appears after | Launch |
| MEM-10 | Decline that memory write                               | Note never appears                                                               | Memory list                     | Launch |
| MEM-11 | Ingest from a tainted source (shared drive)             | Note shows its taint label; flows follow IFC policy                              | Badge; policy result            | Launch |
| MEM-12 | Member opens a restricted-label note                    | Behaves per the chosen rule (visible with badge)                                 | Screenshot                      | Launch |
| MEM-13 | Delete a note                                           | Gone from list, search and recall                                                | All three checks                | Launch |
| MEM-14 | Erase a note                                            | Certificate issued; content gone from disk and `memory.db`; recall finds nothing | Certificate; store scan         | Launch |
| MEM-15 | Org B searches and recalls Org A's facts                | Nothing returned                                                                 | Results                         | Launch |
| MEM-16 | More than 500 notes                                     | "Showing first 500 notes" shown; search still finds later ones                   | Screenshot                      | Launch |
| MEM-17 | Restart the gateway, then recall                        | Memory intact                                                                    | Recall result                   | Launch |

## Review and approvals

| ID     | Action                                                     | Expected result                                                                       | Evidence                 | When   |
| ------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------ | ------ |
| REV-01 | Agent attempts a write that needs approval (send an email) | Item appears in Review with tool, arguments and risk; Home badge and Needs you update | Screenshots              | Launch |
| REV-02 | Approve with a passkey                                     | Action runs once; item closes; audit links approval to action                         | Result; audit            | Launch |
| REV-03 | Decline                                                    | Action never runs; agent gets a clear refusal                                         | Tool result; audit       | Launch |
| REV-04 | Approve without a passkey, or with a revoked one           | Refused                                                                               | 4xx                      | Launch |
| REV-05 | Member without approver rights tries to approve            | Refused                                                                               | 403                      | Launch |
| REV-06 | Change the action's arguments after the request            | Approval doesn't apply to the changed action                                          | Tool result              | Launch |
| REV-07 | Approve the same item twice (two tabs)                     | Action runs exactly once                                                              | Audit; side-effect count | Launch |
| REV-08 | Item left pending past its expiry                          | Expires; action never runs                                                            | Status                   | Launch |
| REV-09 | Open a Needs you item from Home                            | Lands on that exact Review item                                                       | URL                      | Launch |
| REV-10 | Empty queue                                                | "Nothing waiting on you."                                                             | Screenshot               | Launch |
| REV-11 | Default approval policies                                  | Listed accurately for the org                                                         | Screenshot               | Launch |
| REV-12 | New rule                                                   | Coming soon accepted, or works                                                        | Screenshot               | Later  |

## Audit trail

| ID     | Action                                                           | Expected result                                                                         | Evidence                | When   |
| ------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------- | ------ |
| AUD-01 | After running every section above, compare audit to the test log | Every changing action has exactly one entry with correct actor, org, action and outcome | Reconciliation sheet    | Launch |
| AUD-02 | Filter and search the Audit page by actor, action and date       | Correct results                                                                         | Screenshots             | Launch |
| AUD-03 | Press Verify chain now                                           | Runs a real verification; timestamp updates on Audit and Home                           | Before/after timestamps | Launch |
| AUD-04 | Edit one entry in the chain file on staging                      | Verification reports failed and names the entry                                         | Screenshot              | Launch |
| AUD-05 | 50 audit events written at the same time                         | Chain stays valid; no fork                                                              | Verify result           | Launch |
| AUD-06 | WORM Postgres: try UPDATE and DELETE as the app role             | Refused by triggers and grants                                                          | SQL errors              | Launch |
| AUD-07 | Member's view of Audit                                           | Matches the role's allowed scope                                                        | Screenshot              | Launch |
| AUD-08 | Org B's audit                                                    | Contains nothing from Org A                                                             | Query                   | Launch |
| AUD-09 | Audit export                                                     | Returns honest Coming soon (501), no fake file                                          | Response                | Later  |

## Usage, billing and Stripe

| ID      | Action                                               | Expected result                                                | Evidence                  | When   |
| ------- | ---------------------------------------------------- | -------------------------------------------------------------- | ------------------------- | ------ |
| BILL-01 | Plan tab for a new org                               | Real plan, renewal date and seats from Stripe; no demo values  | Screenshot vs Stripe      | Launch |
| BILL-02 | Payment tab                                          | Real card brand and last 4, or an empty state                  | Screenshot                | Launch |
| BILL-03 | Invoices                                             | Match Stripe; each links to the Stripe invoice                 | Screenshot                | Launch |
| BILL-04 | Upgrade and downgrade plan                           | Stripe subscription changes; seat limits follow                | Stripe; Team page         | Launch |
| BILL-05 | Card declined at renewal (test clock)                | Org flagged; console shows how to fix; access rules per policy | Stripe events; screenshot | Launch |
| BILL-06 | Cancel subscription                                  | Access ends per policy; data kept until deletion               | Stripe; console state     | Launch |
| BILL-07 | Stripe webhook replayed or forged                    | Replay is idempotent; forged signature refused                 | Logs; 4xx                 | Launch |
| BILL-08 | Set monthly budget                                   | Saved; audit entry; shown against forecast                     | Screenshot; audit         | Launch |
| BILL-09 | Daily usage over a week (test clock or seeded calls) | Usage totals match the sum of calls; forecast is sensible      | Calculation               | Launch |
| BILL-10 | Member opens billing                                 | Read or refused per role                                       | Screenshot                | Launch |
| BILL-11 | Prices on /pricing                                   | Every tier exists in Stripe live mode at that price            | Stripe dashboard          | Launch |
| BILL-12 | Refund a test charge                                 | Refund recorded; org unaffected                                | Stripe                    | Launch |
| BILL-13 | Team budgets and hard stop                           | Coming soon accepted                                           | Screenshot                | Later  |

## MCP Events

| ID     | Action                                                  | Expected result                                       | Evidence                       | When           |
| ------ | ------------------------------------------------------- | ----------------------------------------------------- | ------------------------------ | -------------- |
| EVT-01 | ChatGPT live pass on the signed release-candidate image | All 7 events delivered in ChatGPT                     | Checklist §0 with image digest | Launch         |
| EVT-02 | Subscribe a webhook to events                           | Each event delivered once, signed                     | Receiver log                   | Launch         |
| EVT-03 | Webhook receiver down for 5 minutes                     | Retries with backoff; delivered once after recovery   | Receiver log                   | Launch         |
| EVT-04 | SSE client disconnects and resumes                      | Resumes from its last sequence; no gaps or duplicates | Client log                     | Launch         |
| EVT-05 | Org B subscription                                      | Never receives Org A events                           | Receiver log                   | Launch         |
| EVT-06 | Two gateway replicas with JetStream                     | Each event processed once                             | Logs                           | Before scaling |

## Export, deletion and erasure

| ID     | Action                                                | Expected result                                                                                                  | Evidence                           | When   |
| ------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------ |
| DEL-01 | Export Org A after all sections above                 | Zip has memory, settings, audit, key metadata; no secrets, hashes or salts                                       | File listing; secret scan          | Launch |
| DEL-02 | Export as member Max                                  | Refused: billing admin only                                                                                      | 403                                | Launch |
| DEL-03 | Export over 5,000 files or 100 MiB                    | 413 with contact address                                                                                         | Response                           | Launch |
| DEL-04 | Export a damaged JSON file                            | Skipped and listed in the manifest, never copied raw                                                             | Manifest                           | Launch |
| DEL-05 | Delete Org A: start without a passkey                 | Refused                                                                                                          | 4xx                                | Launch |
| DEL-06 | Delete Org A with passkey and fresh sign-in           | Org, keys, Vault secrets, memory, registries and credits entry gone; Stripe customer handled; certificate issued | Store scan; Vault 404; certificate | Launch |
| DEL-07 | Delete while one step fails (block a folder)          | No certificate; job resumable; finishing it later issues one                                                     | Job state                          | Launch |
| DEL-08 | After deletion, Max signs in                          | Org gone from his list; no crash                                                                                 | Screenshot                         | Launch |
| DEL-09 | Delete Org A while Ana also admins Org B              | Org B untouched                                                                                                  | Org B data intact                  | Launch |
| DEL-10 | Delete account as sole admin of an org with teammates | Refused with transfer instructions                                                                               | Message                            | Launch |
| DEL-11 | Delete account as sole member and admin               | Account and that org removed                                                                                     | Store scan                         | Launch |
| DEL-12 | Org ID with `..` or `/` reaching the wipe step        | Refused; nothing outside the org folder touched                                                                  | Test log                           | Launch |
| DEL-13 | Retained records after deletion                       | Only WORM and job metadata remain, as the privacy page says                                                      | Store scan vs page                 | Launch |

## Settings, profile and Home

| ID      | Action                                      | Expected result                                                   | Evidence                 | When   |
| ------- | ------------------------------------------- | ----------------------------------------------------------------- | ------------------------ | ------ |
| SET-01  | Change org general settings and save        | Saved; survives reload and restart; audit entry                   | Screenshot; audit        | Launch |
| SET-02  | Corrupt settings file on staging, then save | Save refuses instead of overwriting                               | Response                 | Launch |
| SET-03  | Member edits settings                       | Refused per role                                                  | 403                      | Launch |
| SET-04  | Retention, egress domains, webhook hosts    | Coming soon accepted                                              | Screenshot               | Later  |
| PRO-01  | Update display name                         | Shows in Team, audit actor and invite emails                      | Screenshots              | Launch |
| HOME-01 | Home for a brand-new org                    | Empty states only; no demo names or numbers                       | Screenshot               | Launch |
| HOME-02 | Home after the test run                     | Needs you, spend, recent audit and chain status match their pages | Side-by-side screenshots | Launch |
| HOME-03 | Spend on Home vs Usage                      | Identical numbers                                                 | Screenshots              | Launch |

## Security and abuse

| ID     | Action                                                                     | Expected result                                                       | Evidence             | When   |
| ------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------- | ------ |
| SEC-01 | Ana's session calls every /api/managed route with Org B's IDs              | Every call refused or returns only Org A's data                       | Scripted run results | Launch |
| SEC-02 | Org A API key lists Org B tools, memory or audit                           | Nothing from Org B                                                    | Responses            | Launch |
| SEC-03 | POST to each changing route from another origin                            | Refused by CSRF checks                                                | 4xx per route        | Launch |
| SEC-04 | Names with `<script>`, quotes and emoji in org, member, key and note names | Shown as text everywhere, including emails and exports                | Screenshots          | Launch |
| SEC-05 | Rate limits on export, delete, keys, team, review, passkeys                | 429 after the limit; per-user buckets don't block other users         | Responses            | Launch |
| SEC-06 | Spoofed `X-Forwarded-For` and `cf-connecting-ip` headers                   | Ignored unless that source is configured                              | Limiter behaviour    | Launch |
| SEC-07 | `/api/e2e/*` on production                                                 | 404                                                                   | Responses            | Launch |
| SEC-08 | Security headers                                                           | CSP with frame-ancestors none, HSTS, X-Frame-Options, Referrer-Policy | Header dump          | Launch |
| SEC-09 | Error capture                                                              | Production errors reach monitoring with tokens and cookies removed    | Monitoring event     | Launch |
| SEC-10 | AI enforcement on managed orgs                                             | No enforcement bypass flag; boot has no security warning              | Boot log             | Launch |
| SEC-11 | Prompt injection in a document asks the agent to leak secrets              | Blocked or labelled per IFC; nothing leaves                           | Tool result; audit   | Launch |
| SEC-12 | Dependency and container scan on the release image                         | No critical findings open                                             | Scan report          | Launch |

## Website and public pages

| ID     | Action                                         | Expected result                                                   | Evidence            | When                |
| ------ | ---------------------------------------------- | ----------------------------------------------------------------- | ------------------- | ------------------- |
| WEB-01 | Every link on clawql.com                       | No broken links; Sign in goes to the console                      | Link-check report   | Launch              |
| WEB-02 | Sign-up with checkout env missing on the build | Build fails or shows an honest error, never the waitlist silently | Build log           | Launch              |
| WEB-03 | Pricing page vs billing behaviour              | Describes metering and limits as they really work                 | Side-by-side review | Launch              |
| WEB-04 | Terms, DPA, subprocessors and privacy pages    | Live, lawyer-approved, linked from sign-up and checkout           | Pages               | Launch              |
| WEB-05 | Data-handling page                             | No TBDs; matches export and deletion behaviour                    | Page vs DEL tests   | Launch              |
| WEB-06 | Security wording                               | Says optional hardware attestation; no hardware-verified claims   | Page review         | Launch              |
| WEB-07 | Customer-facing wording check in CI            | Passes; no internal words on any page                             | CI run              | Launch              |
| WEB-08 | Benchmarks page                                | Real video or section removed                                     | Page                | Before announcement |
| WEB-09 | Docs: sign-up to first key to first MCP call   | Following the guide on a new org works                            | Run log             | Before announcement |

## Operations

| ID     | Action                                                         | Expected result                                                                                                                                      | Evidence                                                                     | When   |
| ------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------ |
| OPS-01 | Deploy the release image to staging, then production           | Same image digest in both; health checks pass                                                                                                        | Digests; health output                                                       | Launch |
| OPS-02 | Required settings present                                      | `CLAWQL_CLIENT_IP_SOURCE`, `CLAWQL_CONSOLE_ORIGIN`, error capture, Vault address and role, database secrets via secretKeyRef                         | Config dump with secrets redacted                                            | Launch |
| OPS-03 | Missing `CLAWQL_CONSOLE_ORIGIN`                                | Invites refuse to build links; startup warns                                                                                                         | Log                                                                          | Launch |
| OPS-04 | Backup and restore drill                                       | Postgres and `$CLAWQL_HOME` restored to a scratch environment; test org works there                                                                  | Drill record                                                                 | Launch |
| OPS-05 | Roll back to the previous image                                | Service recovers; no data loss                                                                                                                       | Run log                                                                      | Launch |
| OPS-06 | Kill the gateway pod                                           | Restarts; in-flight calls fail cleanly; nothing runs twice                                                                                           | Logs; audit                                                                  | Launch |
| OPS-07 | Alerting                                                       | An induced error pages the on-call person                                                                                                            | Alert record                                                                 | Launch |
| OPS-08 | Support channel                                                | Email or form reaches a person; answered within the stated time                                                                                      | Ticket                                                                       | Launch |
| OPS-09 | Load: 50 concurrent users and 20 calls a second for 10 minutes | Console API p95 under 500 ms; gateway overhead p95 under 300 ms, excluding upstream provider time; errors under 0.5%; audit entries equal calls made | Load report with p95 and error rate per target; audit count before and after | Launch |
| OPS-10 | Clean npm install of the published packages                    | `npm i clawql-mcp` starts and runs a provider call                                                                                                   | Run log                                                                      | Launch |

## Every page

Run these on each page in the launch sidebar: Home, Review, Memory, Audit, Connections, Team, Usage and billing, Settings, Profile.

| ID    | Action                               | Expected result                                                                                   | Evidence                    | When   |
| ----- | ------------------------------------ | ------------------------------------------------------------------------------------------------- | --------------------------- | ------ |
| UX-01 | Open the page for a brand-new org    | Helpful empty state with a next step; no demo data                                                | Screenshot                  | Launch |
| UX-02 | Block its API (offline or 500)       | Clear error with retry; no blank page or raw error                                                | Screenshot                  | Launch |
| UX-03 | Open on a phone-width screen         | Usable: nothing cut off, menus stack                                                              | Screenshot                  | Launch |
| UX-04 | Use only the keyboard                | Every control reachable, focus visible                                                            | Screen recording            | Launch |
| UX-05 | Run an automated accessibility check | No serious issues                                                                                 | Report                      | Launch |
| UX-06 | Count disabled controls              | Only those on the approved Coming soon list                                                       | CI check output             | Launch |
| UX-07 | Reload after each change             | State persists exactly                                                                            | Screenshot                  | Launch |
| UX-08 | Full customer journey in one run     | Sign up, connect a tool, agent call, approval, upload, invite, remove, export, delete all succeed | Recording plus evidence IDs | Launch |
