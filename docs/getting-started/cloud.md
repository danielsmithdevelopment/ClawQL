# Ontologiql Cloud — signup to first MCP call

Managed Ontologiql (built on ClawQL): human signup on [ontologiql.com/signup](https://ontologiql.com/signup/), console on **`cloud.ontologiql.com`** (same `apps/dashboard` surface as self-host, with `CLAWQL_CONSOLE_SURFACE=managed`), then Streamable HTTP MCP with an issued API key.

This page is the **product path** once your org is provisioned. It does **not** claim that every hostname is already live in DNS — confirm `cloud.ontologiql.com` (or your tenant host) resolves before treating steps as production evidence.

**Related:** [MCP clients](https://docs.ontologiql.com/mcp-clients) · [Migrate to 8.0](./migrate-to-8.0.md) · [Ontologiql Cloud marketing](https://ontologiql.com/cloud/) · [Agent setup (self-host / Cloud Agents)](./agent-setup.md) · [Run Ontologiql on your computer](./ontologiql-runner.md)

## Path overview

| Step               | Where                                                   | Outcome                                                                               |
| ------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1. Sign up         | [ontologiql.com/signup](https://ontologiql.com/signup/) | Early-access request form on ontologiql.com/signup/ until hosted pricing is announced |
| 2. Open console    | `https://cloud.ontologiql.com` (after provision)        | Session on the managed console                                                        |
| 3. Issue first key | **Connections & keys**                                  | One-time `cqk_…` secret; scopes for `/mcp` (`search` / `execute`)                     |
| 4. First MCP call  | Client → `https://<gateway-host>/mcp`                   | Authenticated Streamable HTTP MCP tools/list or `search`                              |

Ontologiql is **not** an identity provider. Humans sign in via Supabase (or a customer identity provider for enterprise SSO). Agents use **API keys** (or customer OIDC JWTs) — never the human session JWT.

## 1. Sign up

1. Open [ontologiql.com/signup](https://ontologiql.com/signup/).
2. Submit the **request-access** form with a work email and what you want to run. Provisioning is operator-gated until your org exists.
3. After provision, open the console URL you were given (typically `https://cloud.ontologiql.com` or a tenant hostname). Complete passkey / sign-in as prompted.

Do not paste session cookies or Supabase JWTs into agent configs. Agents hold **capabilities** (scoped keys), not human credentials.

## 2. Add a provider connection (optional)

1. Open **Connections & keys** → **Add connection**. Pick a bundled provider (GitHub, Slack, Linear, …).
2. **Add account** with an API key/token, or **Sign in with OAuth** when the provider supports it (Google, Microsoft, Slack user). Billing admins only; a fresh sign-in within 5 minutes is required to add or rotate.
3. Secrets are encrypted at rest under the org home (`orgs/<orgId>/vault/connection-secrets.json`) with **`CLAWQL_CONNECTION_SECRETS_KEY`** (or `CLAWQL_SECRET_CONNECTION_SECRETS_KEY`). Production keys must be **64 hex characters** or **base64 encoding exactly 32 bytes** (optional `CLAWQL_CONNECTION_SECRETS_KEY_ID` for rotation). Ciphertext is AES-GCM with AAD binding `orgId|accountId`. The gateway resolves secrets **per request by the caller's org** — they are never injected into `process.env` at boot. The console shows only the last four characters after save. Removing an account deletes the ciphertext and invalidates the gateway cache immediately. Org data export skips these files.
4. OAuth redirect URLs are built only from **`CLAWQL_CONSOLE_ORIGIN`** (PKCE; `state` bound to the console session, 10-minute TTL, one-time). Tokens refresh on the server.

Agent-proposed MCP sources still land in **Review** for approve/decline — that path is unchanged.

## 3. Issue your first API key

1. In the managed console, open **Connections & keys** (`/connections`).
2. Create a key. Enable at least **Tools** (scopes `search` + `execute` for `/mcp`). Add **Models** / **Memory** only if you need `/v1` or `/memory`.
3. Copy the raw secret (`cqk_…`) when it is shown — it is displayed **once**. Store it in your client secret store, not in vault memory notes or chat.

Issuing a key may require device-bound passkey step-up (managed Approver / admin path). If create is blocked, complete security-key registration under Profile / Settings first.

## 4. Point an MCP client at Cloud

Use **Streamable HTTP** (URL), not stdio `npx clawql-mcp`.

Example Cursor / MCP host config (replace host and key):

```json
{
  "mcpServers": {
    "clawql": {
      "url": "https://cloud.ontologiql.com/mcp",
      "headers": {
        "Authorization": "Bearer cqk_YOUR_KEY"
      }
    }
  }
}
```

Some clients accept `X-API-Key` instead of `Authorization: Bearer`. Gateway auth modes and HTTP detail: [MCP clients](https://docs.ontologiql.com/mcp-clients).

Do **not** use Acme fixture hosts (`acme.cloud.ontologiql.com`). Point clients at `https://cloud.ontologiql.com/mcp` (or the tenant / gateway base shown on **Home → Your gateway** after provision). The console **Gateway** page is nav-hidden for launch and an empty inventory shell — it is not a fixture hostname picker.

## 5. First MCP call

After the client connects:

1. List tools — you should see Core tools such as **`search`**, **`execute`**, **`audit`**, **`cache`** (plus memory tools unless disabled for the tenant).
2. Call **`search`** with a short query (for example a vendor or operation name). With the empty-by-default 8.0 catalog, results stay thin until your org enables a provider pack — that is expected.
3. Prefer **`search` → `execute`** for writes; high-risk writes park for human resume in **Review**.

Smoke without a full IDE (once the host resolves and the key is valid) — Streamable HTTP requires initializing a session and passing the returned `Mcp-Session-Id` header on subsequent calls:

```bash
# 1. Initialize a Streamable HTTP MCP session and capture Mcp-Session-Id
MCP_SESSION_ID=$(curl -sS -D - -o /dev/null -X POST "https://cloud.ontologiql.com/mcp" \
  -H "Authorization: Bearer ${CLAWQL_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl-smoke","version":"1.0.0"}}}' \
  | awk 'tolower($1)=="mcp-session-id:" {gsub(/\r/,"",$2); print $2}')

# 2. List tools
curl -sS -X POST "https://cloud.ontologiql.com/mcp" \
  -H "Authorization: Bearer ${CLAWQL_API_KEY}" \
  -H "Mcp-Session-Id: ${MCP_SESSION_ID}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

# 3. Call search on your new organization
curl -sS -X POST "https://cloud.ontologiql.com/mcp" \
  -H "Authorization: Bearer ${CLAWQL_API_KEY}" \
  -H "Mcp-Session-Id: ${MCP_SESSION_ID}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search","arguments":{"query":"status"}}}'
```

Exact Streamable HTTP framing can vary by client (SSE `data:` frames or JSON responses); **Home → Your gateway** (and Connections & keys) are the operator-facing witnesses for host and key setup.

## Production harness must stay off

Managed production images **strip** `/api/e2e/*` at build time. With `CLAWQL_E2E_HARNESS` unset, those routes must **404**. How to confirm on a live URL: [Cloud E2E README — Production / live verify](https://github.com/danielsmithdevelopment/ClawQL/blob/main/apps/dashboard/e2e-cloud/README.md#production--live-verify).

## Migrating from 7.x / empty catalog

Cloud tenants follow the same 8.0 defaults as self-host: empty provider catalog until opted in, loopback-first auth patterns on self-host edges, and Panguard opt-in on `standard`. Operator checklist: [Migrating to ClawQL 8.0.0](./migrate-to-8.0.md).

## Next steps

- [MCP clients](https://docs.ontologiql.com/mcp-clients) — stdio vs HTTP, auth modes
- [Using search & execute](https://docs.ontologiql.com/learn/search-and-execute-mcp) — first hands-on lesson
- [For teams](./getting-started-for-teams.md) — shared vault sync and golden hosts
- [Secure defaults](../security/secure-defaults.md) — escape hatches that must stay off on Cloud
