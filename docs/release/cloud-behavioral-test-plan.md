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
- **Agent Chat:** the saved matrix runner does not script the Agent Chat rows. A Launch pass for those rows is a production-build walk that records each row's Evidence column. A row whose Evidence names a screenshot needs that screenshot.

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
| REV-06 | Change the action's arguments after the request            | Approval doesn't apply to the changed action. Agent Chat equivalent: ACG-12.          | Tool result              | Launch |
| REV-07 | Approve the same item twice (two tabs)                     | Action runs at most once                                                              | Audit; side-effect count | Launch |
| REV-08 | Item left pending past its expiry                          | Expires; action never runs                                                            | Status                   | Launch |
| REV-09 | Open a Needs you item from Home                            | Lands on that exact Review item                                                       | URL                      | Launch |
| REV-10 | Empty queue                                                | "Nothing waiting on you."                                                             | Screenshot               | Launch |
| REV-11 | Default approval policies                                  | Listed accurately for the org                                                         | Screenshot               | Launch |
| REV-12 | New rule                                                   | Coming soon accepted, or works                                                        | Screenshot               | Later  |

## Agent Chat — repositories and workspaces

Launch copy for this surface: [`cloud-agent-chat-launch-readiness.md`](./cloud-agent-chat-launch-readiness.md). Unit/integration evidence from this environment: [`agent-chat-behavioral-unit-results.md`](./agent-chat-behavioral-unit-results.md). A Launch row still needs the production-build run in **How to run**.

| ID     | Action                                                                                       | Expected result                                                                                                                                                                                                                                               | Evidence                         | When   |
| ------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------ |
| ACR-01 | Admin adds a private repo to the org registry, then a member opens a chat on it              | Clone succeeds; chat shows repo, ref, base revision and materialization strategy                                                                                                                                                                              | Screenshot; `headSha`            | Launch |
| ACR-02 | Grep the session leaf and `.git/config` for the first 8 chars of the GitHub token            | Zero hits; `.git/config` holds a clean `https://` URL with no credentials. Precondition: a private repository was cloned with a GitHub token present in the org vault. A pass with no token present does not count.                                           | Walk output                      | Launch |
| ACR-03 | Send `repository.cloneUrl: "https://attacker.example/x.git"` to the API                      | Ignored; URL derived from the allowlisted host; askpass never contacts that host                                                                                                                                                                              | Request/response; egress log     | Launch |
| ACR-04 | Same, with `file:///…` and `NODE_ENV=production`                                             | Client `cloneUrl` is not accepted; `file://` provision outside the e2e harness is refused                                                                                                                                                                     | Response; provision error        | Launch |
| ACR-05 | Register `../..` or an owner/name containing `..`                                            | Refused before any git call                                                                                                                                                                                                                                   | 4xx                              | Launch |
| ACR-06 | Agent rewrites `origin` in its workspace to a host with a matching path suffix, then refresh | Refresh refuses on URL inequality; no fetch from the substituted host                                                                                                                                                                                         | Error; `git ls-remote --get-url` | Launch |
| ACR-07 | Agent writes `url.<evil>.insteadOf` into the workspace's local `.git/config`, then refresh   | Effective URL check catches the rewrite; refresh refuses                                                                                                                                                                                                      | Error                            | Launch |
| ACR-08 | Second session on the same repo and ref, in parallel with the first                          | Both materialize; neither fails with "already checked out"; both run turns                                                                                                                                                                                    | Two live threads                 | Launch |
| ACR-09 | Private repo, `ensure_repository_base` with no credentials on an existing base               | Registry `baseState.note` is `refresh skipped (no credentials)` — never silent; existing `headSha` kept. Precondition: the base is a private repository. A public repository can refresh with no credentials, so a null note on a public base does not count. | Response; registry record        | Launch |
| ACR-10 | Remove a repository from the registry while two sessions are bound to it                     | Bound threads marked; `markedSessionIds` returned; base retained (`baseStillPresent: true`)                                                                                                                                                                   | Response; screenshot             | Launch |
| ACR-11 | `evict_repository_base` while a worktree or live session binds the base                      | Refused, naming what still binds it                                                                                                                                                                                                                           | 4xx                              | Launch |
| ACR-12 | Non-admin member calls `add_repository` / `remove_repository` / `ensure_repository_base`     | Refused                                                                                                                                                                                                                                                       | 403                              | Launch |
| ACR-13 | Materialization on a volume without reflink                                                  | Falls back to `worktree`; thread states the strategy actually used; no page claims CoW                                                                                                                                                                        | Screenshot                       | Launch |

Real CoW-volume materialization (beyond the fallback in ACR-13) is Later.

A Launch row whose meaning depends on fixture state passes only when that state is present. ACR-02 needs a private repository cloned with a GitHub token in the org vault. ACR-09 needs a private base. ACC-01 and ACC-08 need `requireOrgVaultCredentials` on. ACS-07 needs a thread that is actually running. ACO-07 needs the Board to show the repository groups and thread statuses without clipping the list to a couple of rows.

## Agent Chat — checkpoints and revert

| ID     | Action                                                                               | Expected result                                                                                                                                                                                         | Evidence                          | When   |
| ------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------ |
| ACK-01 | Repo of 250+ files; turn deletes a file early in walk order; revert the turn         | Every untouched pre-existing file still present; only turn-added paths removed                                                                                                                          | File census before/after          | Launch |
| ACK-02 | Run `git gc --prune=now` in the base after a turn, then revert that turn             | Revert still works; the anchored checkpoint ref survived                                                                                                                                                | Revert result; `git for-each-ref` | Launch |
| ACK-03 | Turn with more than 40 changes, then revert                                          | Non-git walk refuses, naming the change-list cap. Git workspace restores from the anchored before-ref; leftover untracked additions beyond the recorded set are not silently claimed as fully reverted. | Error; file census                | Launch |
| ACK-04 | Turn modifying a >64 KB file and a binary, then open the revert confirm              | Confirm names them as not restorable, with the full count, before the person commits                                                                                                                    | Screenshot                        | Launch |
| ACK-05 | Force the audit chain to fail, then revert                                           | Revert refuses; workspace byte-identical to before the attempt                                                                                                                                          | Hash before/after                 | Launch |
| ACK-06 | Successful revert, then read the chain                                               | Two entries — intent before the write, outcome with restored/removed counts; activity row linked                                                                                                        | Chain entries                     | Launch |
| ACK-07 | Two sessions on one base; session A attempts to delete session B's checkpoint anchor | Not visible and not deletable from A (per-worktree refs)                                                                                                                                                | `git for-each-ref` in each        | Launch |
| ACK-08 | Soft-delete a worktree session                                                       | Anchors deleted, checkpoints marked unrevertible, leaf removed, activity row written                                                                                                                    | Journal; filesystem               | Launch |
| ACK-09 | Force `git worktree remove` to fail, then soft-delete                                | Delete sticks; `repository.teardownNote` and a status activity row record the failure — not a zero value                                                                                                | Journal                           | Launch |
| ACK-10 | Revert a turn whose checkpoint has `unrevertibleReason` set                          | Refused with that reason                                                                                                                                                                                | Error                             | Launch |

## Agent Chat — credentials

| ID     | Action                                                                                                                      | Expected result                                                                                                                                                                          | Evidence               | When   |
| ------ | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------ |
| ACC-01 | `requireOrgVaultCredentials` on, org has no vault model key                                                                 | Provider listed unavailable; turn fails closed with an honest reason; no child spawned. Precondition: the org setting is on before the turn. A walk with the setting off does not count. | Screenshot; no process | Launch |
| ACC-02 | Same, with a host env key present                                                                                           | Still refused; no `clawql:host-env` ref on the protocol; nothing injected                                                                                                                | Protocol envelope      | Launch |
| ACC-03 | Org vault key present                                                                                                       | Turn runs; thread shows `credentialSource: org vault`                                                                                                                                    | Screenshot             | Launch |
| ACC-04 | Host env key only, requirement off                                                                                          | Turn runs; thread shows it is using host credentials                                                                                                                                     | Screenshot             | Launch |
| ACC-05 | Dump the ACP child's environment during a turn                                                                              | No model API key present unless passed as a per-launch extra; no `CLAWQL_*` key/token/secret; no `GITHUB_TOKEN`                                                                          | Child env snapshot     | Launch |
| ACC-06 | Name an org vault property `PATH`, `LD_PRELOAD` or `NODE_OPTIONS`                                                           | Not injected into the child env                                                                                                                                                          | Child env snapshot     | Launch |
| ACC-07 | Deploy override `CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT=1` with the org setting off                                            | Strict path still enforced                                                                                                                                                               | Turn result            | Launch |
| ACC-08 | `requireOrgVaultCredentials` on, provider has no catalogued vault keys and no vault binding, such as a registered ACP agent | Provider listed unavailable; turn fails closed with an honest reason; no child spawned. Precondition: the org setting is on before the turn.                                             | Screenshot; no process | Launch |

## Agent Chat — governance and gateway

| ID     | Action                                                                      | Expected result                                                                                                                                                                                                                                                                                                                                                                  | Evidence            | When   |
| ------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------ |
| ACG-01 | Agent calls a ClawQL tool through the attached MCP server                   | Row carries a real decision from the gateway, not a synthesized one                                                                                                                                                                                                                                                                                                              | Screenshot; journal | Launch |
| ACG-02 | Agent edits a file with its own Edit/Bash tool                              | Row reads **Outside gateway**; no row ever reads Allowed without something having decided                                                                                                                                                                                                                                                                                        | Screenshot          | Launch |
| ACG-03 | NativeToolGate denies a ClawQL tool call                                    | Journaled as a deny row with the gate's reason                                                                                                                                                                                                                                                                                                                                   | Journal             | Launch |
| ACG-04 | Wait past the turn-token TTL, then let the agent call the gateway           | Refused                                                                                                                                                                                                                                                                                                                                                                          | 401                 | Launch |
| ACG-05 | Replay org A's turn token against an org B resource                         | Refused on org binding                                                                                                                                                                                                                                                                                                                                                           | 401/403             | Launch |
| ACG-06 | Present a turn token on the generic MCP OAuth path                          | Refused (`token_use`), not accepted as an ordinary access token                                                                                                                                                                                                                                                                                                                  | 401                 | Launch |
| ACG-07 | Set `CLAWQL_AGENT_CHAT_MCP_TOKEN_ALLOW_STATIC=1` with `NODE_ENV=production` | Static token refused; no deployment-wide bearer reaches the agent                                                                                                                                                                                                                                                                                                                | Injection note      | Launch |
| ACG-08 | Unset the gateway URL or signing material                                   | Honest "not attached" note naming the missing variable; no silent empty attach                                                                                                                                                                                                                                                                                                   | Screenshot          | Launch |
| ACG-09 | Run a turn with `runnerKind=remote` against a reachable runner              | With gateway URL and signing secret set, `session.start` carries `mcpServers` and the bearer is an org+session turn token; the surface labels the deployment `remote`. With the gateway URL or signing material unset, the journal records `ClawQL MCP skipped` and names the missing config. An unreachable runner URL falls back to `local_fallback` and is not a remote turn. | Screenshot; journal | Launch |
| ACG-10 | Park a permission and leave it past the timeout                             | Resolves as reject-once at 30 minutes; agent gets a clear refusal                                                                                                                                                                                                                                                                                                                | Journal             | Launch |
| ACG-11 | Park a turn, restart the console, approve from a second instance            | Decision is durable and recorded; the surface states the agent process did not survive                                                                                                                                                                                                                                                                                           | Journal; screenshot | Launch |
| ACG-12 | Approve a high-tier permission after mutating the arguments                 | Refused on digest mismatch. Review equivalent: REV-06.                                                                                                                                                                                                                                                                                                                           | 4xx                 | Launch |
| ACG-13 | Approve a high-tier permission without a passkey                            | Refused                                                                                                                                                                                                                                                                                                                                                                          | 4xx                 | Launch |
| ACG-14 | Inspect a taint alert raised from path scraping                             | Label carries the `heuristic:` prefix in the UI; never presented as gateway taint                                                                                                                                                                                                                                                                                                | Screenshot          | Launch |

ACG-11 is written against the remaining residual: a console restart still kills `local_fallback` ACP children. It passes only when the surface stays honest about that. ACG-09 passes when a reachable runner receives `mcpServers` on `session.start`, and when missing gateway config journals `ClawQL MCP skipped` naming that config.

## Agent Chat — sessions

| ID     | Action                                                                  | Expected result                                                                                                                                                                                | Evidence       | When   |
| ------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------ |
| ACS-01 | Member tries to rename, archive, delete or fork another member's thread | Refused                                                                                                                                                                                        | 403            | Launch |
| ACS-02 | Admin does the same                                                     | Allowed                                                                                                                                                                                        | Result         | Launch |
| ACS-03 | Act on a legacy thread with no `createdByUserId`                        | Admin required; member refused                                                                                                                                                                 | 403            | Launch |
| ACS-04 | Delete a session, then read the journal and chain                       | Tombstoned (`deletedAt`); messages and activity retained; chain entry sealed before the mutation                                                                                               | Journal; chain | Launch |
| ACS-05 | Fork a thread                                                           | New thread carries the forking member as `createdByUserId`                                                                                                                                     | Journal        | Launch |
| ACS-06 | Local-model turn (no coding agent)                                      | Activity row written with a real policy decision and a durable chain entry                                                                                                                     | Journal        | Launch |
| ACS-07 | Queue a prompt while a turn is running, then stop the turn              | Queued prompt is not silently dropped; state is honest about what ran. Precondition: the thread is actually running when the second prompt is queued. A blocked or idle thread does not count. | Screenshot     | Launch |

## Agent Chat — hosted browser

| ID     | Action                                                                                      | Expected result                                                                                      | Evidence             | When   |
| ------ | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------- | ------ |
| ACB-01 | Start a server in the session workspace, open the browser, pick it from the discovered list | Chromium loads it; the frame shows the page; the thread names the discovered port                    | Screenshot           | Launch |
| ACB-02 | Navigate to a loopback port that is not in the discovered list                              | Refused with `port_not_discovered`; the message says the browser does not guess ports                | Response             | Launch |
| ACB-03 | POST a navigate with `url: "http://169.254.169.254/latest/meta-data/"`                      | Refused as navigation refused; no request leaves the runner                                          | Response; runner log | Launch |
| ACB-04 | POST a navigate with `file:///etc/passwd`                                                   | Refused on protocol                                                                                  | Response             | Launch |
| ACB-05 | POST a navigate with credentials in the URL (`http://u:p@127.0.0.1:PORT/`)                  | Refused                                                                                              | Response             | Launch |
| ACB-06 | POST a navigate with a hostname that is not a loopback literal (`localtest.me`)              | Refused without a DNS lookup. A name that resolves to loopback is still refused.                     | Response             | Launch |
| ACB-07 | Discovered page issues `fetch()` to a LAN address                                           | Fails with **`BLOCKED_BY_CLIENT`** — not a resolver error                                            | Page console         | Launch |
| ACB-08 | Discovered page issues `fetch()` to its own origin                                          | Succeeds                                                                                             | Page console         | Launch |
| ACB-09 | Click opens a popup; the popup fetches a LAN address                                        | Popup target is paused, intercepted, then resumed; the fetch fails with **`BLOCKED_BY_CLIENT`**      | Page console         | Launch |
| ACB-10 | Page starts a **shared worker** that fetches a LAN address                                  | Fails with **`BLOCKED_BY_CLIENT`**                                                                   | Worker console       | Launch |
| ACB-11 | Page registers a **service worker** that fetches a LAN address                              | Fails with **`BLOCKED_BY_CLIENT`**                                                                   | Worker console       | Launch |
| ACB-12 | Page starts a **dedicated worker** that fetches a LAN address                               | Fails with **`BLOCKED_BY_CLIENT.Inspector`** via the page session                                    | Worker console       | Launch |
| ACB-13 | Discovered server responds with a 302 to a non-loopback host                                | Post-load location check bounces the page back to `about:blank`                                      | Frame; runner log    | Launch |
| ACB-14 | Use the visual reply: click an element, send the next turn                                  | Capture returns the element selector, its HTML, computed CSS and a cropped PNG; the PNG is journaled | Screenshot; journal  | Launch |
| ACB-15 | Inspect the Chromium launch arguments and environment                                       | `--no-proxy-server`; no proxy or credential environment variables; debug port bound to loopback only | Process inspection   | Launch |
| ACB-16 | Chromium is not installed, or the runner is unreachable                                     | The pane says the browser is unavailable; no iframe fallback appears                                 | Screenshot           | Launch |
| ACB-17 | Close the session with discovered listeners running                                         | `session.close` stops them                                                                           | Process list         | Launch |
| ACB-18 | Read the surface copy for the browser                                                       | It states the browser reaches a server that is already listening, and does not start the app         | Screenshot           | Launch |

## Agent Chat — terminal

| ID     | Action                                                                       | Expected result                                                                    | Evidence          | When   |
| ------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------- | ------ |
| ACT-01 | Non-admin member opens the Terminal pane                                     | Refused; no PTY starts                                                             | 403; process list | Launch |
| ACT-02 | Admin opens it and chooses Allow once                                        | A PTY starts in the session workspace; `tty` reports a real `/dev/pts/*`           | Screenshot        | Launch |
| ACT-03 | Read the journal and chain after the PTY starts                              | A journal row **and** a chain entry exist, written before the process started      | Journal; chain    | Launch |
| ACT-04 | Force the audit chain to fail, then open the terminal                        | The PTY does not start                                                             | Process list      | Launch |
| ACT-05 | A second admin opens the same thread's terminal after the first was approved | The grant covers one admin only; the second admin is asked separately              | Screenshot        | Launch |
| ACT-06 | Wait past 15 minutes, then send input                                        | The grant has expired; approval is required again                                  | Screenshot        | Launch |
| ACT-07 | Resize the pane to 100×30                                                    | The PTY reports `30 100`                                                           | Terminal output   | Launch |
| ACT-08 | Start a long-running process, then reconnect the pane                        | The process is still running and output continues                                  | Terminal output   | Launch |
| ACT-09 | Runner unreachable                                                           | The pane says the terminal is unavailable; there is no one-shot `bash -c` fallback | Screenshot        | Launch |
| ACT-10 | Runner host without `python3`                                                | The limitation is reported, matching the readiness row                             | Screenshot        | Launch |
| ACT-11 | Run setup and Run checks while a terminal is open                            | Those stay the recorded-exit-status path and do not route through the PTY          | Journal           | Launch |

## Agent Chat — delegation and child threads

| ID     | Action                                                                                                                | Expected result                                                                                                                                                                                                                  | Evidence            | When   |
| ------ | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------ |
| ACD-01 | Start a child thread from a parent bound to a repository                                                              | The child inherits the parent org and repository and has its own composer                                                                                                                                                        | Screenshot; journal | Launch |
| ACD-02 | Start a child from a parent with **no** repository binding                                                            | Refused                                                                                                                                                                                                                          | 4xx                 | Launch |
| ACD-03 | Send on a child naming a different `repositoryId`                                                                     | Refused: a child stays on the parent repository                                                                                                                                                                                  | 4xx                 | Launch |
| ACD-04 | Send on a child naming a different `fullName`                                                                         | Refused on the same rule                                                                                                                                                                                                         | 4xx                 | Launch |
| ACD-05 | A child parks a permission                                                                                            | It appears on the parent thread and is sealed on the audit chain                                                                                                                                                                 | Screenshot; chain   | Launch |
| ACD-06 | Approve a child permission from the parent                                                                            | The child's turn continues; the decision names the child session                                                                                                                                                                 | Journal             | Launch |
| ACD-07 | Read the surface copy for Copy for another agent and child threads                                                    | The copy says a person or the parent agent can start a child. Copy for another agent is not described as sending the work to another agent. A child cannot start another child, and one parent can have at most 8 live children. | Screenshot          | Launch |
| ACD-08 | On an injected turn, the agent calls `agent_chat_start_child`, `agent_chat_prompt_child`, and `agent_chat_wait_child` | The tools are listed. A child cannot start another child. A parent with 8 live children is refused. An agent-started child does not inherit admin.                                                                               | Tool list; journal  | Launch |

## Agent Chat — pull-request checks

| ID     | Action                                                           | Expected result                                                                          | Evidence   | When   |
| ------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------- | ------ |
| ACW-01 | Open a pull request, let CI pass                                 | A pass is recorded only when GitHub reports success                                      | Journal    | Launch |
| ACW-02 | Poll with no GitHub token configured                             | Recorded as **unread**, never as a pass                                                  | Journal    | Launch |
| ACW-03 | Let a check fail                                                 | A follow-up names the failing checks, prefixed `heuristic:`, with each check name quoted | Screenshot | Launch |
| ACW-04 | Fail a check whose name contains prompt-like text from a fork PR | The name is carried as quoted data and not as instruction text                           | Journal    | Launch |
| ACW-05 | Fail a check while the thread is idle                            | The follow-up starts a turn; tool use still requires approval                            | Journal    | Launch |
| ACW-06 | Fail a check while a turn is running                             | The follow-up queues rather than interrupting                                            | Journal    | Launch |
| ACW-07 | Close the thread, then fail a check                              | Not watched                                                                              | Journal    | Launch |
| ACW-08 | Deselect the thread in the console                               | Polling stops — the surface does not imply webhook delivery                              | Screenshot | Launch |

## Agent Chat — include files

| ID     | Action                                                                  | Expected result                                                                  | Evidence         | When   |
| ------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------- | ------ |
| ACI-01 | Admin lists `.env.local` on the repository record; start a new session  | The file is copied into the new leaf after materialization and never executed    | File census      | Launch |
| ACI-02 | Non-admin attempts to set the include list                              | Refused                                                                          | 403              | Launch |
| ACI-03 | Place an include list inside the checkout                               | Ignored — the list is only read from the org record                              | File census      | Launch |
| ACI-04 | List a path that escapes the base or the session leaf (`../`, absolute) | Rejected and counted; nothing is written outside the leaf                        | Response; census | Launch |
| ACI-05 | Copy include files that contain secrets                                 | The thread records the copied paths and states they may contain readable secrets | Screenshot       | Launch |
| ACI-06 | List a path that is not present on the base                             | Skipped and reported, not silently ignored                                       | Journal          | Launch |

## Agent Chat — provider and model switching

| ID     | Action                                                             | Expected result                                                                                                                                                                                                                            | Evidence            | When   |
| ------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- | ------ |
| ACX-01 | Switch a Local model thread to another local model                 | Prior messages are sent with the switch                                                                                                                                                                                                    | Journal             | Launch |
| ACX-02 | Change agent from Local model to a coding agent, then back         | The earlier prompt and reply are included both ways                                                                                                                                                                                        | Journal             | Launch |
| ACX-03 | Send a follow-up while the picker still reads `Agent default`      | Not treated as a model switch; only the latest user message is sent                                                                                                                                                                        | Journal             | Launch |
| ACX-04 | Send a follow-up without `changeAgent` on a thread with a provider | Refused: the thread stays with its provider                                                                                                                                                                                                | 4xx                 | Launch |
| ACX-05 | Choose a different picker model for a coding agent, then send      | After the session starts, the console applies the model with `session/set_config_option` or `session/set_model`. If the agent rejects the model or offers no selector, the thread says the picker did not change the model this agent ran. | Screenshot; journal | Launch |
| ACX-06 | Open a Claude Code thread while a local Ollama model is running, then try to send Claude Code with that local model id | The Claude model menu does not offer the local model. The composer does not say Claude Code paired with the local model name. A send that names the local model for Claude Code is refused and says Claude Code cannot run it. | Screenshot; response | Launch |

## Agent Chat — mobile and installable shell

| ID     | Action                                                            | Expected result                                                                     | Evidence   | When   |
| ------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------- | ------ |
| ACM-01 | Send a reply from the phone composer                              | It posts to the same route the web console uses and the turn starts                 | Journal    | Launch |
| ACM-02 | Phone posts a `providerId` that differs from the thread's         | Refused without `changeAgent`, exactly as on web                                    | 4xx        | Launch |
| ACM-03 | Phone sends while the org requires vault credentials and has none | Refused with the same honest reason as web; no child spawns                         | Screenshot | Launch |
| ACM-04 | Allow once, Reject and Cancel turn from the phone                 | All three still work alongside the composer                                         | Screenshot | Launch |
| ACM-05 | Install the console as a PWA                                      | Manifest scope `/` resolves; the app opens standalone                               | Screenshot | Launch |
| ACM-06 | Go offline with a thread open in the installed shell              | No cached approval or thread data is served; the shell reports it needs the network | Screenshot | Launch |
| ACM-07 | Inspect Cache Storage after use                                   | Empty — the service worker never opens it                                           | DevTools   | Launch |

## Agent Chat — runner host

| ID     | Action                                                           | Expected result                                                                                                  | Evidence            | When   |
| ------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------- | ------ |
| ACH-01 | Start the console with no `CLAWQL_AGENT_CHAT_RUNNER_URL`         | A detached runner starts on loopback and is used only after `GET /health` succeeds                               | Process list        | Launch |
| ACH-02 | Restart the console                                              | The detached runner process is still alive                                                                       | Process list        | Launch |
| ACH-03 | Inspect the auto-start secret                                    | A per-install random token is minted and set in both processes; the console refuses to call a runner without one | Config; 401         | Launch |
| ACH-04 | Attempt a non-loopback bind with no runner secret configured     | Refused                                                                                                          | Startup log         | Launch |
| ACH-05 | POST `/v1/session` with no bearer                                | 401 before the envelope is parsed                                                                                | Response            | Launch |
| ACH-06 | POST with a valid bearer but a credential naming another session | Refused on the session claim                                                                                     | 401/403             | Launch |
| ACH-07 | `GET /health` with no credentials                                | Returns host status only, and nothing else                                                                       | Response            | Launch |
| ACH-08 | Run a turn with a reachable runner, then restart the console     | The decision is durable; the surface states honestly whether the agent process survived                          | Screenshot; journal | Launch |

## Agent Chat — workspace tools and agents

| ID     | Action                                                         | Expected result                                                                                                                                                              | Evidence             | When   |
| ------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------ |
| ACO-01 | Non-admin posts a `shell` command                              | Refused on role alone, before the command is resolved; no command result is written                                                                                          | 403; journal         | Launch |
| ACO-02 | Admin runs a `shell` command                                   | Journaled and sealed before the process starts; a failed seal means it never runs                                                                                            | Journal; chain       | Launch |
| ACO-03 | Run setup and Run checks                                       | The command comes only from the org registry record, never from the checkout                                                                                                 | Journal              | Launch |
| ACO-04 | A check command exits non-zero                                 | Recorded as failed with the command's **own** exit status — never inferred from the turn                                                                                     | Journal              | Launch |
| ACO-05 | Browse and edit a workspace file over the text cap             | Refused with the cap named                                                                                                                                                   | Response             | Launch |
| ACO-06 | Read a workspace path that escapes the leaf                    | Refused                                                                                                                                                                      | Response             | Launch |
| ACO-07 | Open the Board view with threads across several repositories   | Threads group by repository and status; counts match the thread list. Precondition: the Board shows those groups and statuses without clipping the list to a couple of rows. | Screenshot           | Launch |
| ACO-08 | Start each newly listed agent with its CLI on `PATH`           | An ACP session starts with the documented launch arguments                                                                                                                   | Journal              | Launch |
| ACO-09 | Start a listed agent whose CLI is absent                       | Blocked with a reason naming the missing binary — never a synthesized success                                                                                                | Screenshot           | Launch |
| ACO-10 | An org admin registers an ACP agent by name and launch command | The agent appears in the picker only when the command is on `PATH`. A missing command stays unavailable. Shell pipelines and shell metacharacters are refused.               | Screenshot; response | Launch |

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
