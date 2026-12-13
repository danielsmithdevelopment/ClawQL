# W3 — Console actions & production-shaped routes (go-live)

Branch: `cursor/console-silent-ctas-f7e8` (follow-up to `cursor/console-actions-routes-f7e8`)

## Button inventory

| Control                                | Page                                                                    | Disposition                              | Notes                                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Sign out                               | Sidebar + Profile                                                       | **Fixed**                                | `POST /api/managed/auth/sign-out` clears cookies → `/`                                                         |
| Invite people                          | Team                                                                    | **Deferred (disabled)**                  | `inviteManagedTeamPersonEffect` is in-memory fixture only; identity-provider invites remain the path           |
| Save changes                           | Settings → General                                                      | **Fixed**                                | `POST /api/managed/settings` persists + audit                                                                  |
| Add host / Add domain / Edit retention | Settings → Network & Data & privacy                                     | **Deferred (disabled)**                  | Full hosts/retention settings store not on go-live; `DisabledAction` titles; General Save remains live         |
| Add a key                              | Profile                                                                 | **Fixed**                                | WebAuthn enroll via `/api/managed/security-keys` (no `/api/e2e/keys`)                                          |
| Save limits                            | Usage → Payment                                                         | **Fixed**                                | `POST /api/managed/usage` `save_limits` → `Dashboard/usage-limits.json` + audit; GET overlays saved limits     |
| Upload documents                       | Memory                                                                  | **Deferred (disabled)**                  | Console upload BFF deferred; ingest via gateway `/memory`                                                      |
| New rule                               | Review → Policies                                                       | **Deferred (disabled)**                  | Policy authoring editor deferred                                                                               |
| Sign out everywhere else               | Profile                                                                 | **Fixed**                                | Live `POST /session/end-others` (no harness)                                                                   |
| Delete organization                    | Settings → Advanced                                                     | **Fixed (honest request)**               | Live marker = **deletion requested** only; no certificate; WebAuthn fail-closed (refuses until assertion path) |
| Create a key                           | Connections                                                             | Already worked                           | Unchanged                                                                                                      |
| Billing portal / Manage plan           | Usage                                                                   | Already worked                           | Unchanged                                                                                                      |
| Review approve/decline                 | Review                                                                  | Already worked                           | Unchanged                                                                                                      |
| New key group / Add connection         | Connections                                                             | **Deferred (disabled)**                  | Authoring wizards deferred; Create a key remains live                                                          |
| Add a skill                            | Skills                                                                  | **Deferred (disabled)**                  | Manual skill authoring deferred                                                                                |
| New decision site                      | Gateway                                                                 | **Deferred (disabled)**                  | Site authoring deferred                                                                                        |
| Watch / schedule / subscription CTAs   | Automations                                                             | **Deferred (disabled)**                  | Authoring UIs deferred                                                                                         |
| End session                            | Sessions                                                                | **Deferred (disabled)**                  | Sessions end BFF deferred                                                                                      |
| Edit approvers / Manage person         | Team                                                                    | **Deferred (disabled)**                  | Approvers via Review policies; person manage via identity provider                                             |
| Remaining muted console buttons        | Audit, Connections row actions, Profile recovery/rename, Home nav links | **Deferred (disabled + `title` reason)** | Explicit UX reasons via `DisabledAction` / `disabled`+`title`; no silent no-ops                                |

## Route disposition

| Route                                                                                                                                 | Harness       | Production                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------- |
| `POST /org/delete`                                                                                                                    | e2e world     | **Live** admin + fresh sign-in + WebAuthn fail-closed + **deletion requested** marker (not complete)    |
| `POST /session/enforce`                                                                                                               | e2e world     | **Live** org-scoped console session store                                                               |
| `POST /session/end-others`                                                                                                            | e2e world     | **Live** end non-current sessions + audit                                                               |
| `GET /session`                                                                                                                        | e2e world     | **Live** session snapshot                                                                               |
| `GET /audit` (JSON)                                                                                                                   | e2e world     | **Live** managed audit feed                                                                             |
| `/v1/chat/completions`, `/decision`, `/mcp/tools/*`, `/gateway/restart`, `/sync/*`, `/billing/*`, `/events`, `/events/inbound/stripe` | e2e witnesses | **Proxy** when `CLAWQL_MANAGED_GATEWAY_URL` set; else **explicit 404** (console UI does not call these) |
| `/api/e2e/keys`                                                                                                                       | harness-only  | Profile **stopped calling** it; uses `/api/managed/security-keys`                                       |

## Env

- `CLAWQL_MANAGED_GATEWAY_URL` (or `CLAWQL_GATEWAY_URL`) — optional proxy target for API-shaped paths on the console host.
