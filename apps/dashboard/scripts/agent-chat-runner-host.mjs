/**
 * Detached console runner host. Survives a console restart.
 * Requires CLAWQL_AGENT_CHAT_RUNNER_TOKEN. Binds loopback unless CLAWQL_AGENT_CHAT_RUNNER_BIND is set.
 */
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { createConsoleRunnerServer, resolveConsoleRunnerBindHost } from "clawql-agents";

const token = process.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN?.trim() ?? "";
if (!token) {
  console.error("CLAWQL_AGENT_CHAT_RUNNER_TOKEN is required");
  process.exit(1);
}

const AGENTS = {
  claude: {
    binaries: ["claude-agent-acp"],
    args: [],
    npx: "@agentclientprotocol/claude-agent-acp",
  },
  codex: { binaries: ["codex-acp"], args: [], npx: "@agentclientprotocol/codex-acp" },
  cursor: { binaries: ["agent", "cursor-agent"], args: ["acp"], npx: null },
  opencode: { binaries: ["opencode"], args: ["acp"], npx: null },
  pi: { binaries: ["pi-acp"], args: [], npx: "pi-acp" },
  grok: { binaries: ["grok"], args: ["agent", "stdio"], npx: "@xai-official/grok" },
  antigravity: { binaries: ["agy"], args: ["acp"], npx: null },
  gemini: { binaries: ["gemini"], args: ["--acp"], npx: null },
  kiro: { binaries: ["kiro-cli"], args: ["acp"], npx: null },
  copilot: { binaries: ["copilot"], args: ["--acp"], npx: null },
  goose: { binaries: ["goose"], args: ["acp"], npx: null },
  cline: { binaries: ["cline"], args: ["--acp"], npx: null },
  qwen: { binaries: ["qwen"], args: ["--acp"], npx: null },
  muse: { binaries: ["muse"], args: ["acp"], npx: null },
  fx: { binaries: ["fx"], args: ["acp"], npx: null },
  droid: { binaries: ["droid"], args: ["exec", "--output-format", "acp"], npx: null },
};

async function findExecutable(names) {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Missing binaries are expected.
      }
    }
  }
  return null;
}

async function resolveLaunch(codingAgent) {
  const row = codingAgent ? AGENTS[codingAgent] : null;
  if (!row) return null;
  if (codingAgent === "pi" && !(await findExecutable(["pi"]))) return null;
  const resolved = await findExecutable(row.binaries);
  if (resolved) return { command: resolved, args: row.args };
  if (!row.npx) return null;
  const npx = await findExecutable(["npx"]);
  if (!npx) return null;
  const args = codingAgent === "grok" ? ["-y", row.npx, "agent", "stdio"] : ["-y", row.npx];
  return { command: npx, args };
}

const host = resolveConsoleRunnerBindHost(process.env);
const port = Number(process.env.CLAWQL_AGENT_CHAT_RUNNER_PORT ?? "") || 7734;
const { server } = createConsoleRunnerServer({
  hostLabel: process.env.CLAWQL_AGENT_CHAT_RUNNER_HOST_LABEL?.trim() || undefined,
  authToken: token,
  env: process.env,
  resolveLaunch,
});

server.listen(port, host, () => {
  console.error(`agent-chat runner listening on ${host}:${port}`);
});
