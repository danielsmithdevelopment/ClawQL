# Cloud Agent Chat

Managed Cloud shows Agent Chat at `/agent-chat`. This is a ClawQL console surface. It is not the self-hosted OpenClaw chat panel.

Journal schema (versioned event fields for parallel tracks): [`cloud-agent-chat-journal-schema.md`](./cloud-agent-chat-journal-schema.md). Console ↔ runner session protocol (Track D1): [`cloud-agent-chat-runner-protocol.md`](./cloud-agent-chat-runner-protocol.md). Next work tracks: [`../release/cloud-agent-chat-next-tracks.md`](../release/cloud-agent-chat-next-tracks.md). Launch claims gate: [`../release/cloud-agent-chat-launch-readiness.md`](../release/cloud-agent-chat-launch-readiness.md).

## What a person sees

- A thread workspace: thread list, transcript with a work log, and a side panel with Changes, Files, Terminal, and Browser. Runners, schedules and webhooks, repository commands, include paths, MCP servers, skills, and ACP registration live on `/agent-chat/setup`. The live thread keeps a short note that points there.
- The thread list shows each stored title with the agent, status, and last update. Stored titles stay the journal text. Search has a visible label.
- Governance counters sit above the transcript. Allowed is a recorded decision count. Outside gateway is visually distinct and means the call did not pass through ClawQL's gateway, so nothing decided it. A guest link stays available under those counters.
- The transcript uses the dashboard chat pieces: message rows, a scrolling transcript, reasoning and tool traces, and a queue for follow-ups that wait while a turn is running.
- The composer owns the provider and model menus. A follow-up stays on that thread's provider unless a person chooses Change agent. On a Local model thread, the next turn sends the selected model and the thread messages so far. A coding-agent turn starts an ACP session and then applies a selected model with the protocol that agent offered: `session/set_config_option` when the agent reports a model config option, or `session/set_model` when the agent still reports session models. Agent default leaves the agent's own model. The thread then shows the model the agent reports. If the agent rejects the selected model, or offers no model selector, the thread records that the picker did not change the run. When a person changes provider, or changes the model on a Local model thread, the next turn includes those prior conversation messages as context. A same-provider coding-agent follow-up sends the latest user message. The coding-agent picker does not count as a model change for carrying prior messages, including when it still says Agent default after the agent reported a model. Copy for another agent forks the thread and opens the agent picker. It does not send the work to another agent, and it is not delegation.
- Start child thread creates a new journal session from a parent that already has a repository. The child inherits the parent's org and repository binding, keeps its own composer, and cannot choose a different repository. A parent with no repository cannot start a child. An unbound child cannot attach a repository on send. A child cannot start another child. One parent can start at most 8 live child threads. Approval remains required on the child. A parked child approval is journaled on the child and shown on the parent with the parent session id. A coding agent on an injected turn can start, prompt, and wait on a child through `agent_chat_list_threads`, `agent_chat_start_child`, `agent_chat_prompt_child`, and `agent_chat_wait_child`. Those tools bind to the parent turn org, session, and repository. An agent-started child cannot inherit admin. The same operations are available as `clawql agent-chat-env` and `POST /api/managed/agent-chat/env`.
- Permission requests appear as a confirmation row with Allow once and Reject.
- The changes panel lists the workspace files and opens each diff in a code block.
- A send during a running turn queues the next message. Stop cancels the running turn.
- The thread, the session list, and each agent reply stay labeled with the provider and model. A coding-agent model menu lists only models that agent offers. A local Ollama model stays on the Local model provider.
- The thread list title is the first user sentence after a leading do-not instruction is dropped. When two listed threads would show the same title, the list adds the last four characters of the thread id. A renamed title stays. The full prompt is on hover.
- Approval required on every coding-agent session. Tool permission requests wait for a person.
- Review lists a parked permission. Allow once or Reject from Agent Chat or Review.
- When a local model server is running on this machine, **Local model** is a provider. The console sends the thread to that server and stores the reply. Coding-agent providers already receive that loopback `baseUrl` (`OPENAI_BASE_URL` / Pi `models.json`) so a local server can back ACP when an official agent is installed. Local model stays the no-agent fallback.
- Claude Code, Codex, Cursor, OpenCode, Pi, Grok Build, Antigravity, Gemini CLI, Kiro, Copilot CLI, Goose, Cline, Qwen Code, Muse Code, fx, and Droid appear in the picker. An agent is selectable when its official CLI or ACP adapter is installed on the server.
- An org admin can register another ACP agent by name and launch command on Agent Chat setup. That agent appears in the picker only when the command is on `PATH`. A missing command stays unavailable. Registration is journaled. Shell pipelines and shell metacharacters are refused; the console launches the program with argv directly.
- The Board groups the threads already in the journal by repository, with status, host, and the last recorded command result.
- Dictate uses the browser speech API and appends the transcript to the composer. It does nothing when the browser has no speech recognition.
- Kiro appears in the picker and is selectable only when `kiro-cli` is on `PATH`.
- Setup and check commands are stored on the org repository from Agent Chat setup. They are never read from the checkout. A check passes only when that command exits 0. A finished turn is not a pull-request check pass. The Changes pane shows the last recorded command result when one exists.
- An org admin can store per-repository MCP servers (name plus URL or command) and skill paths. Those entries are admin-recorded and never read from the checkout. A command must name a program on PATH and must not contain shell metacharacters. Storing servers is sealed on the audit chain before the registry write. On turn start the console injects them alongside the ClawQL gateway. A customer-attached MCP server is labeled **Outside gateway** unless its traffic actually passes through the ClawQL gateway. This console does not proxy customer servers, so it does not claim gateway enforcement for them. Skill paths attach only when they stay inside the session workspace or an admin allowlist; path escape is refused. Skills stay nav-hidden for launch.
- An org admin can store relative include paths on the repository (for example `.env.local`). After a session leaf is materialized, those named files are copied from the org base into the leaf when they exist. This copies named files. It does not run repository scripts, and the list is never read from a file inside the checkout. Paths that escape the base or the session workspace are rejected.
- After a thread opens a pull request, follow-through uses a signed GitHub webhook when `CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET` or `GITHUB_WEBHOOK_SECRET` is set. The receiver is `POST /api/webhooks/github/agent-chat`. It accepts `pull_request`, `check_suite`, `check_run`, `pull_request_review`, `pull_request_review_comment`, and `issue_comment` events, verifies `X-Hub-Signature-256`, and refuses unsigned or wrong-secret requests. The event is matched to the org thread that opened that pull request, including threads that are not selected and archived threads that stay readable by id. Soft-deleted threads are skipped. On a failed check, review, comment, or merge conflict, the journal records the event and queues a follow-up. Check names, review text, and comment bodies are quoted as untrusted data. Tool use on that follow-up still requires approval. The console does not merge the pull request.
- When the webhook secret is not configured, the receiver refuses every request. The console still **polls** GitHub (`watch_pull_request`) while a thread with an open pull request is selected. That poll is the fallback. It does not watch unselected or closed threads. The poll continues while a thread is selected even after a webhook secret is set. The journal stores GitHub's own conclusion (`success`, `failure`, `pending`, or `unread`). A pass is recorded only when GitHub reports success. The org GitHub token comes from the org vault, Connections, or `CLAWQL_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`. The console does not read another application's credential files. If no token is available, or GitHub cannot be read, the thread says checks could not be read and does not invent a pass. When GitHub reports failed checks, the console queues a follow-up on the thread. The follow-up is labeled `heuristic:` and quotes each check name as untrusted data.
- A Terminal pane is an interactive shell for an org admin. The PTY process is owned by the console runner, not by Next.js. The browser uses xterm.js for create, attach, input, resize, and scrollback. The working directory is the session workspace. Approval is required before the PTY starts: Allow once or Reject. Allow once covers that admin and that thread for 15 minutes. There is no automatic allow. The Allow once decision and the PTY start are each sealed on the audit chain before the grant is stored or the shell starts. A failed seal does not open the terminal. The terminal stays outside the gateway. The runner needs `python3`. A terminal exists only when the runner is reachable. If the runner is unreachable, the UI says the terminal is unavailable and does not fall back to a one-shot `bash -c` box.
- Run setup and Run checks stay the recorded-exit-status mechanism. They use the stored repository command, wait up to 120 seconds, and keep the first 8,000 characters of output. A check passes only when that command exits 0.
- The Browser pane streams headless Chromium that runs on the console runner. The console forwards click, type, and navigation. It lists loopback servers whose process working directory is this session workspace. Opening a listed server loads it in that Chromium. Navigation accepts only a discovered loopback port and a path. Any other address is refused. Starting the org-stored command is an explicit action. A typed URL does not start a server. Page requests to any host other than `127.0.0.1` are refused. A window, frame, or worker the page starts is held until that same refusal is attached. Visual reply captures HTML, computed CSS, and a cropped PNG, attaches them to the composer, and journals the capture. If Chromium cannot start, the pane says the browser is unavailable. It does not fall back to an iframe.
- When no runner URL is set, the console starts a loopback runner process and uses it only after `GET /health` succeeds. `CLAWQL_AGENT_CHAT_RUNNER_DISABLED=1` keeps the local CLI fallback. If the runner does not come up, the thread stays on `local_fallback`.
- An org admin can create a schedule or a webhook automation on Agent Chat setup. Each one is bound to one registered repository and one agent, stored under `Dashboard/agent-chat-automations.json`. A new org shows **No schedules or webhooks yet.** The managed `/automations` page stays nav-hidden.
- A webhook URL includes an unguessable token. A missing or wrong token is refused. A valid webhook journals the trigger and starts an Agent Chat turn. If the agent cannot start, the thread records the blocked reason and does not invent a reply.
- Schedules fire when this console process ticks due jobs (`tickAgentChatAutomationsEffect`, or the in-process poller). This is not a distributed scheduler. The poller starts when an admin loads or saves automations on this process. A console restart stops the poller. Schedules do not fire while it is stopped. A schedule that came due while the poller was stopped fires once on the next tick after an admin loads or saves automations again. Missed intervals are not replayed.
- An org member who can see a thread can create a **guest link** with an expiry (at most 7 days). The token is 32 bytes from a CSPRNG, encoded base64url, and stored hashed. Possession of the token is the guest credential. The guest page at `/agent-chat/guest` shows the transcript and recorded decisions. It cannot send, approve, reject, or change the thread. Expired, revoked, or wrong-org tokens fail closed. Creating and revoking a link is journaled. The guest view omits workspace paths, clone URLs, pending argument JSON, command output, and visual-reply captures. Transcript text is the thread the guest was invited to read.

## Repositories (ADR 0021 / 0023)

Coding-agent threads need a real checkout. Org repositories live in `Dashboard/repositories.json`; an admin **Add to org** registers `owner/name` once. The console keeps one base under `Dashboard/repo-bases/<repoId>` and materializes each session leaf from that base (CoW when the volume supports reflink, otherwise `git worktree`, otherwise a plain copy). After that, named include paths stored on the org repository are copied from the base into the leaf when those files exist. This copies named files. It does not run repository scripts. When files are copied, the thread records the paths and says they can contain secrets the agent can read. Unregistered `owner/name` still uses the ADR 0021 per-thread shallow clone. The thread shows which strategy ran — it never claims CoW on a volume that cannot do it.

## What the server does

1. Stores the session in the org journal (`Dashboard/agent-sessions.json`, under `orgs/<orgId>/` in multi-tenant mode).
2. Looks for official coding-agent CLIs on `PATH`, then for admin-registered ACP launch commands. It does not read credential files.
3. Starts the chosen coding agent over its official Agent Client Protocol command:
   - Claude Code: `claude-agent-acp`, or `npx -y @agentclientprotocol/claude-agent-acp` when that adapter is not installed
   - Codex: `codex-acp`, or `npx -y @agentclientprotocol/codex-acp`
   - Cursor: `agent acp` or `cursor-agent acp`
   - OpenCode: `opencode acp`
   - Pi: `pi-acp`, which needs `pi` on `PATH`. When Pi reports no model and a loopback local model is running, Cloud Agent Chat writes a Pi `models.json` under the org home and points Pi at that local server. Pi's own login stays in Pi's agent directory when Pi already lists a model.
   - Grok Build: `grok agent stdio`, or `npx -y @xai-official/grok agent stdio`
   - Antigravity: `agy acp`
   - Gemini CLI: `gemini --acp`
   - Kiro: `kiro-cli acp`
   - Copilot CLI: `copilot --acp` ([GitHub Copilot CLI ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server); stdio is the default)
   - Goose: `goose acp` ([goose CLI commands](https://goose-docs.ai/docs/guides/goose-cli-commands/))
   - Cline: `cline --acp` ([Cline ACP](https://docs.cline.bot/usage/acp))
   - Qwen Code: `qwen --acp` ([Qwen Code Zed integration](https://qwenlm.github.io/qwen-code-docs/en/users/integration-zed/))
   - Muse Code: `muse acp` ([Muse Code editors over ACP](https://meta-models.github.io/muse-code-sdk/next/guides/editors-acp/))
   - fx: `fx acp` ([fx ACP server](https://fx.sh/docs/using-fx/acp))
   - Droid: `droid exec --output-format acp` ([Factory IDE integrations](https://docs.factory.com/ide-integrations))
   - A registered ACP agent: the argv the admin stored, resolved on `PATH`
4. If the chosen agent is not installed, or cannot start a session, the thread is recorded as blocked with that agent's reason (missing CLI, authentication, or missing API key). It does not make up an answer.
5. If Local model is chosen and a loopback model server is up, the console sends the selected model and the thread messages there and stores the model's reply.
6. After a coding-agent session starts, a selected model is passed with `session/set_config_option` or the legacy `session/set_model` call when the agent offered that path. The thread label uses the model the agent reports. The console does not invent a model switch the agent did not accept. When the agent cannot take the picker model, the thread keeps a system note that the picker did not change the run.
7. When a person changes provider or model, the next turn includes the prior conversation messages. A coding-agent follow-up still sends only the latest user message; the carried context on a provider switch is the prior messages in the prompt.
8. Stores assistant message text only. Reasoning chunks stay out of the reply. A Pi version banner that the adapter prints before the answer is not stored as the reply.
9. Answers an unanswered permission request with reject.
10. Each coding agent keeps its own login. Model API keys prefer the **org provider vault** (`vault/providers.json` / Connections with matching vault properties — ADR 0022). When only the host `process.env` has a key, the UI says **Credentials: using host credentials**. On `local_fallback` the console injects resolved keys into the ACP child; a remote runner receives **opaque secret refs** on `session.start`, never raw host env. When **Require org vault for Agent Chat model credentials** is on, a key-based agent is available only with a vault binding. A missing key, and an agent with no catalogued vault keys, stay unavailable. A self-authenticating agent such as `claude-agent-acp` signs in with its own account. The org-vault gate and API-key refs do not cover that login; the surface says so, and the child can spawn and then report that authentication is required. The console does not read another application's credential files.

## Secrets manager import

Org admins can open `/secrets` (also linked from Settings → Advanced) to configure a Connect-compatible HTTP endpoint with a Connect token or a service-account token. The token is stored under the org vault (`vault/secrets-manager.json`, mode `0600`) and is never returned by the API. Configure, import, and disconnect are sealed on the audit chain before the vault write. The endpoint must be http or https and must not carry URL credentials. The hostname is resolved before the request, and every resolved address is refused when it is link-local or a cloud metadata address. The request then connects to a checked address and sends the original Host header. Loopback and private Connect hosts are allowed. A redirect from the manager is refused, the redirect target is checked the same way, and the stored token is not forwarded.

The page lists vaults and items **by title only**. An admin can import a selected field into an ADR 0022 org-vault property (`openaiApiKey`, `anthropicApiKey`, …). Imported values are write-only in the UI.

If the manager is unreachable or refuses the token, configure / list / import fail. The console does not copy host environment keys and call that a successful import. This integration is tested against a local fake Connect server. It is not a claim that ClawQL has been measured against the live 1Password service.

Sessions (`/sessions`) reads the same journal.

## Known limitation — parked permissions

Parked approvals are journal-backed: any console instance can allow or reject against the stored `argumentDigest`, and the in-process waiter map is only a fast path. That is durable **decision** state, not durable **agent** state.

- After a console process restart, the journal still holds the pending permission and a person can decide it. On `local_fallback` the child ACP process is gone, so the turn does not continue. When `CLAWQL_AGENT_CHAT_RUNNER_URL` points at a reachable runner, that runner owns the ACP child and `session.attach` can catch up.
- The restart unit test clears the in-process waiter map and then approves; it does **not** kill an ACP child. Treat "survives restart" claims as decision durability only until D4 + a reachable runner.
- Timeout without a person decision still resolves as `reject-once` (fail closed). Default park timeout is 30 minutes (`CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS`); raise it when push-to-phone latency needs more headroom.

## Governance on the work log (honesty)

When `CLAWQL_MANAGED_GATEWAY_URL` and turn-token signing material are set, the console injects the org ClawQL MCP endpoint into ACP `session/new`. On `local_fallback` that happens in-process. When `CLAWQL_AGENT_CHAT_RUNNER_URL` points at a reachable runner, the same servers ride on `session.start`. ClawQL tools the coding agent calls then hit NativeToolGate / Panguard on the gateway. The work log records **ClawQL MCP attached** or **ClawQL MCP skipped** for that turn. Gate denies that surface in tool detail JSON become real **Blocked** / **Parked** badges — never a synthetic Allowed. A successful ClawQL tool row stays **Outside gateway**. The wrap may stamp `toolName` onto an `ok: true` JSON result after NativeToolGate allows the call, but that receipt is not a stored gateway decision and is not shown as Allowed. Gateway WORM ids are not yet copied onto the ACP row. Agent-native Edit/Bash stay **Outside gateway**.

Without that gateway URL + token, coding-agent tools started over ACP do **not** pass through ClawQL's MCP gateway, so ordinary tool rows have no policy decision (**Outside gateway**). Badges for Allowed, Parked, and Blocked appear only when something actually decided (permission park, person approve/reject, gate deny, or agent unavailable).

When a ClawQL tool result carries `sessionIfcLabels` or `ifcLabels`, those labels are shown as gateway taint. A turn token also binds the MCP request session to the Agent Chat journal session so those labels accumulate on that chat. Path-scraped file bodies stay labeled **Heuristic**. A surface may only display a decision that something actually decided.

## Not claimed

- Cursor and Antigravity stay unavailable until `agent` / `cursor-agent` or `agy` is installed.
- Amp is not in the catalog. Amp's own docs did not publish an ACP command.
- A registered ACP agent is not probed beyond `PATH`. The console does not invent a reply when that command is missing.
- Claude Code, Codex, Grok Build, Gemini CLI, Copilot CLI, Goose, Cline, Qwen Code, Muse Code, fx, and Droid can start here and still need that agent's own login or API key before a model answers.
- Self-hosted dashboard chat is documented in [`agent-chat.md`](./agent-chat.md).
- An "Allowed" badge on an ACP tool call, including a ClawQL success whose receipt names the tool. Allow stays uncorrelated until a gateway decision id is attached.
- Gateway WORM ids correlated onto ACP tool rows.
- Governance enforcement on agent-native Edit/Bash.
- A `local_fallback` turn surviving a console restart. Only a reachable runner owns the ACP child.
- An interactive terminal when the console runner is unreachable. The Terminal pane then says the terminal is unavailable.
- Environment tools when the gateway cannot reach the console (`CLAWQL_AGENT_CHAT_CONSOLE_URL`). Child turns still need the coding-agent CLI, and approval stays on the child.
- Copy for another agent as delegation. That action forks the thread so a person can choose another agent.
- Watching a pull request after the webhook secret is unset, except by polling the selected thread.
- Automatic merge of a pull request. Follow-through queues a prompt; a person still approves tool use.
- Treating GitHub check names, review text, or comment bodies as instructions.
- A live hosted browser when no runner is reachable, or when Chromium cannot start on that runner.
- An iframe of a typed URL as a browser.
- A guest link as a public edit URL, a login substitute, or a way to approve or reject a parked permission.
