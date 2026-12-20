# ADR 0022: Agent Chat model credentials from per-org vault secrets

- Status: Accepted
- Date: 2026-12-18
- Related: [ADR 0020 Cloud Agent Chat](./0020-cloud-agent-chat-harvest.md), [ADR 0021 repository provisioning](./0021-agent-chat-repository-provisioning.md) (lands separately), [local provider vault](../getting-started/local-provider-vault.md), [vault provider secrets](../deployment/vault-provider-secrets.md), [console ↔ runner protocol](../dashboard/cloud-agent-chat-runner-protocol.md)

## Context

Cloud Agent Chat starts official coding-agent CLIs over ACP on `local_fallback`, or posts to a remote runner when one is reachable. Today the ACP child inherits allowlisted model API keys from the **host** `process.env` (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY`, …). On a shared managed console that conflates org A and org B with the operator's host credentials.

Managed Cloud already stores org-scoped secrets as:

1. **`$ORG_HOME/vault/providers.json`** — same KV property names as HashiCorp `secret/clawql/providers` / Provider secrets UI.
2. **Connections** — encrypted `vault/connection-secrets.json` with `vaultProperty` mapped through the provider catalog.

Agent Chat must prefer those org vault values for coding-agent model logins, without reading another application's credential files (ADR 0020 / AGENTS.md).

## Decision

| Topic                  | Rule                                                                                                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Catalog                | Coding-agent model keys are first-class provider-vault catalog entries (`openaiApiKey` → `OPENAI_API_KEY`, `anthropicApiKey` → `ANTHROPIC_API_KEY`, …). Same import/UI path as other provider secrets.                 |
| Precedence             | For each allowlisted model env key: **org vault** (Connections materialization overrides `providers.json` for the same property) → else **host env** → else absent.                                                    |
| `local_fallback`       | Console resolves secrets server-side and injects values only into the ACP child env via the existing allowlist (`filterAcpChildEnv` extras). Never log secret values.                                                  |
| Remote runner          | `session.start` carries **opaque secret refs** (`clawql:org-vault:<orgId>:<vaultProperty>` or `clawql:host-env:<ENV_KEY>`), never raw host env values. The runner resolves refs in its own trust boundary.             |
| Honesty                | Provider availability surfaces a non-secret reason: **Credentials: org vault** or **Credentials: using host credentials**. Absence of both is not claimed as a vault miss when the agent still uses its own CLI login. |
| Non-goals (this slice) | HashiCorp ESO sync of the new catalog rows; auto-creating Connection accounts; reading Cursor/Claude/Codex app credential files.                                                                                       |

### Org vault key → coding-agent env

| Vault property    | Env key             | Typical agents            |
| ----------------- | ------------------- | ------------------------- |
| `openaiApiKey`    | `OPENAI_API_KEY`    | Codex, Pi (API), OpenCode |
| `anthropicApiKey` | `ANTHROPIC_API_KEY` | Claude Code               |
| `claudeApiKey`    | `CLAUDE_API_KEY`    | Claude Code (alias)       |
| `codexApiKey`     | `CODEX_API_KEY`     | Codex                     |
| `geminiApiKey`    | `GEMINI_API_KEY`    | Gemini CLI                |
| `googleApiKey`    | `GOOGLE_API_KEY`    | Gemini CLI                |
| `xaiApiKey`       | `XAI_API_KEY`       | Grok Build                |
| `cursorApiKey`    | `CURSOR_API_KEY`    | Cursor agent              |

## Consequences

- Multi-tenant Agent Chat can use per-org model keys without putting raw secrets on the runner wire.
- Solo / single-tenant hosts still work via host env, labeled honestly when no org vault value exists.
- Provider secrets UI and `clawql secrets` gain the model-key rows after catalog regeneration.
- Remote runners must learn the opaque ref scheme before they can materialize org vault keys; until then refs are still the only payload (fail closed on missing resolver, not by shipping plaintext).

## Follow-up: require org vault (enforcement)

Optional org setting `agentChatRequireOrgVaultCredentials` (Settings → Advanced) and deploy override `CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT=1` refuse host_env entirely: no injection, no `clawql:host-env:…` refs. A key-based provider is available only when a vault binding resolved for it. A missing key, and an agent with no catalogued vault keys, stay unavailable and the turn fails closed with an honest reason. Claude Code signs in with its own login; the setting does not cover that login, and the surface says so. Default off so self-hosted installs that rely on process env keep working.

## Follow-up: secrets manager import

Org admins may configure a Connect-compatible HTTP manager (Connect host or service-account token against that same API) and import selected fields into the vault properties in the table above. Listing is title-only. Imported values stay write-only. Unreachable manager fails closed and does not treat host env as a successful import. Live 1Password cloud is out of scope until measured with real credentials.
