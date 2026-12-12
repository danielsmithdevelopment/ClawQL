# W3 — Console actions & production-shaped routes (go-live)

Branch: `cursor/console-actions-routes-f7e8`

## Button inventory

| Control                               | Page                                                                                       | Disposition                              | Notes                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Sign out                              | Sidebar + Profile                                                                          | **Fixed**                                | `POST /api/managed/auth/sign-out` clears cookies → `/`                                                         |
| Invite people                         | Team                                                                                       | **Fixed**                                | `POST /api/managed/team` invite (acceptance flags set)                                                         |
| Save changes                          | Settings → General                                                                         | **Fixed**                                | `POST /api/managed/settings` persists + audit                                                                  |
| Add a key                             | Profile                                                                                    | **Fixed**                                | WebAuthn enroll via `/api/managed/security-keys` (no `/api/e2e/keys`)                                          |
| Save limits                           | Usage → Payment                                                                            | **Fixed**                                | `POST /api/managed/usage` `save_limits` + audit                                                                |
| Upload documents                      | Memory                                                                                     | **Deferred (disabled)**                  | Console upload BFF deferred; ingest via gateway `/memory`                                                      |
| New rule                              | Review → Policies                                                                          | **Deferred (disabled)**                  | Policy authoring editor deferred                                                                               |
| Sign out everywhere else              | Profile                                                                                    | **Fixed**                                | Live `POST /session/end-others` (no harness)                                                                   |
| Delete organization                   | Settings → Advanced                                                                        | **Fixed (honest request)**               | Live marker = **deletion requested** only; no certificate; WebAuthn fail-closed (refuses until assertion path) |
| Create a key                          | Connections                                                                                | Already worked                           | Unchanged                                                                                                      |
| Billing portal / Manage plan          | Usage                                                                                      | Already worked                           | Unchanged                                                                                                      |
| Review approve/decline                | Review                                                                                     | Already worked                           | Unchanged                                                                                                      |
| Remaining muted console buttons (~45) | Audit, Automations, Connections, Gateway, Home, Memory, Sessions, Skills, Settings network | **Deferred (disabled + `title` reason)** | Explicit UX reasons; no silent no-ops                                                                          |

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
