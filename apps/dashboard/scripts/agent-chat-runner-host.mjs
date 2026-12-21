/**
 * Detached console runner host. Survives a console restart.
 * Requires CLAWQL_AGENT_CHAT_RUNNER_TOKEN. Binds loopback unless CLAWQL_AGENT_CHAT_RUNNER_BIND is set.
 */
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import {
  createConsoleRunnerServer,
  resolveConsoleRunnerBindHost,
  resolveHostedChromiumPath,
} from "clawql-agents";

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
  hermes: { binaries: ["hermes-acp", "hermes"], args: ["acp"], npx: null },
  openclaw: { binaries: ["openclaw"], args: ["acp"], npx: null },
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

function truthy(raw) {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function hatchRegistryPath(orgId) {
  const home = process.env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  const multi =
    truthy(process.env.CLAWQL_MANAGED_MULTI_TENANT) ||
    Boolean(process.env.CLAWQL_MANAGED_ORG_ID?.trim());
  if (multi) {
    const safe = (orgId ?? "").trim();
    if (!safe || safe.includes("..") || safe.includes("/") || safe.includes("\\")) return null;
    return join(home, "orgs", safe, "Dashboard", "acp-agents.json");
  }
  return join(home, "Dashboard", "acp-agents.json");
}

async function resolveRegisteredLaunch(codingAgent, orgId) {
  if (!codingAgent || !/^acp_[a-f0-9]{12}$/.test(codingAgent)) return null;
  const path = hatchRegistryPath(orgId);
  if (!path) return null;
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.agents)) return null;
  const row = parsed.agents.find((agent) => agent && agent.id === codingAgent);
  if (!row || !Array.isArray(row.argv) || row.argv.length === 0) return null;
  const binary = typeof row.argv[0] === "string" ? row.argv[0] : "";
  if (!binary || binary.includes("/") || binary.includes("\\")) return null;
  const resolved = await findExecutable([binary]);
  if (!resolved) return null;
  const args = row.argv.slice(1).filter((part) => typeof part === "string");
  return { command: resolved, args };
}

async function resolveLaunch(codingAgent, orgId) {
  const row = codingAgent ? AGENTS[codingAgent] : null;
  if (row) {
    if (codingAgent === "pi" && !(await findExecutable(["pi"]))) return null;
    if (codingAgent === "hermes") {
      const hermesAcp = await findExecutable(["hermes-acp"]);
      if (hermesAcp) return { command: hermesAcp, args: [] };
      const hermes = await findExecutable(["hermes"]);
      if (hermes) return { command: hermes, args: ["acp"] };
      return null;
    }
    const resolved = await findExecutable(row.binaries);
    if (resolved) return { command: resolved, args: row.args };
    if (!row.npx) return null;
    const npx = await findExecutable(["npx"]);
    if (!npx) return null;
    const args = codingAgent === "grok" ? ["-y", row.npx, "agent", "stdio"] : ["-y", row.npx];
    return { command: npx, args };
  }
  return resolveRegisteredLaunch(codingAgent, orgId);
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
  void resolveHostedChromiumPath(process.env).then((chromium) => {
    if (chromium) {
      console.error(`hosted browser chromium: ${chromium}`);
      return;
    }
    console.error("hosted browser unavailable: Chromium could not start");
  });
});
