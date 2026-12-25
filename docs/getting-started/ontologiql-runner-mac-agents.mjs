#!/usr/bin/env node
/**
 * One real sandboxed turn per installed agent: login state, edit, commit.
 * Missing agents print SKIP. Claude uses the runner's saved credential.
 * Antigravity stays unavailable while the Keychain is blocked.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function permissionOptionIdFromRequest(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const ids = options
    .map((row) => {
      if (!row || typeof row !== "object") return "";
      const id = row.optionId ?? row.id;
      return typeof id === "string" ? id : "";
    })
    .filter(Boolean);
  const allowOnce = ids.find((id) => /allow[-_ ]?once/i.test(id));
  if (allowOnce) return allowOnce;
  const allow = ids.find((id) => /allow/i.test(id) && !/always/i.test(id));
  if (allow) return allow;
  return ids.find((id) => /allow/i.test(id)) ?? null;
}

function rejectOptionIdFromRequest(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const ids = options
    .map((row) => {
      if (!row || typeof row !== "object") return "";
      const id = row.optionId ?? row.id;
      return typeof id === "string" ? id : "";
    })
    .filter(Boolean);
  return ids.find((id) => /reject/i.test(id)) ?? ids[0] ?? null;
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  await runMacAgentTurns();
}

async function runMacAgentTurns() {
  const root = process.argv[2];
  const clawqlHome = process.argv[3];
  if (!root || !clawqlHome) {
    console.log("FAIL agent turns need a work folder");
    process.exit(1);
  }

  const agentsUrl = pathToFileURL(join(process.cwd(), "packages/clawql-agents/dist/index.js")).href;
  const sandboxUrl = pathToFileURL(
    join(process.cwd(), "packages/clawql-sandbox/dist/index.js")
  ).href;

  let agents;
  let sandbox;
  try {
    agents = await import(agentsUrl);
    sandbox = await import(sandboxUrl);
  } catch {
    console.log("FAIL agent turns need npm run build");
    process.exit(1);
  }

  const {
    CLAUDE_AUTH_CHECKOUT_COMMAND,
    CONSOLE_RUNNER_AGENT_LAUNCH,
    CONSOLE_RUNNER_AGENT_STATE_DIRS,
    CONSOLE_RUNNER_AGENT_STATE_FILES,
    agentGitEnv,
    applyInnerSandboxLaunch,
    claudeAuthEnv,
    filterAcpChildEnv,
    macSandboxUnavailableReason,
    otherConsoleRunnerAgentStateDirs,
    otherConsoleRunnerAgentStateFiles,
    readClaudeAuth,
    resolveConsoleRunnerLaunch,
    runnerHome,
    sessionNpmCacheDir,
    sessionThreadTempDir,
  } = agents;
  const { buildRunnerAgentSeatbeltProfile, sandboxExecArgv } = sandbox;
  const launchEnv = { ...process.env, CLAWQL_HOME: clawqlHome };

  function which(name) {
    const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
    return found.status === 0 ? found.stdout.trim() : "";
  }

  async function acpTurn(launch, cwd, profilePath, childEnv) {
    return await new Promise((resolve) => {
      const argv = sandboxExecArgv(profilePath, {}, launch.command, [...(launch.args ?? [])]);
      const child = spawn("sandbox-exec", argv, {
        cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let buf = "";
      let stderr = "";
      const pending = new Map();
      let nextId = 1;
      const send = (method, params) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        resolve({ ok: false, detail: "timed out" });
      }, 90000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.method === "session/request_permission" && msg.id != null) {
            const optionId =
              permissionOptionIdFromRequest(msg.params) ?? rejectOptionIdFromRequest(msg.params);
            if (optionId) {
              child.stdin.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { outcome: { outcome: "selected", optionId } },
                })}\n`
              );
            }
            continue;
          }
          if (msg.id != null && pending.has(msg.id)) {
            const waiter = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) waiter.rej(new Error(msg.error.message || "ACP error"));
            else waiter.res(msg.result ?? {});
          }
        }
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ ok: false, detail: error.message });
      });
      (async () => {
        try {
          await send("initialize", {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "ontologiql-mac-check", version: "0" },
          });
          const created = await send("session/new", { cwd, mcpServers: [] });
          await send("session/prompt", {
            sessionId: created.sessionId,
            prompt: [
              {
                type: "text",
                text: "Write the text mac-check into mac-agent.txt and commit that file. Do not change other files.",
              },
            ],
          });
          clearTimeout(timer);
          child.kill("SIGTERM");
          resolve({ ok: true, detail: "turn finished" });
        } catch (error) {
          clearTimeout(timer);
          child.kill("SIGTERM");
          const text = `${error instanceof Error ? error.message : "turn failed"} ${stderr}`.trim();
          resolve({ ok: false, detail: text.slice(0, 240) });
        }
      })();
    });
  }

  let failed = 0;
  for (const row of CONSOLE_RUNNER_AGENT_LAUNCH) {
    const installed =
      row.binaries.some((name) => which(name)) ||
      (row.npx && which("npx") && (row.id !== "pi" || which("pi")));
    if (!installed) {
      console.log(`SKIP ${row.id} is not installed`);
      continue;
    }
    if (row.id === "claude" && !readClaudeAuth(launchEnv)) {
      console.log(
        `UNAVAILABLE claude: Run \`claude setup-token\`, then \`${CLAUDE_AUTH_CHECKOUT_COMMAND} oauth\` and paste CLAUDE_CODE_OAUTH_TOKEN, or use \`${CLAUDE_AUTH_CHECKOUT_COMMAND} api-key\` for ANTHROPIC_API_KEY.`
      );
      continue;
    }
    const blocked = macSandboxUnavailableReason(row.id, true, launchEnv);
    if (blocked) {
      console.log(`KEYCHAIN ${row.id}: ${blocked}`);
      continue;
    }
    const resolved = await resolveConsoleRunnerLaunch(row.id, null, process.env);
    if (!resolved) {
      console.log(`SKIP ${row.id} is not installed`);
      continue;
    }
    const launch = applyInnerSandboxLaunch(row.id, resolved, true, launchEnv);
    if (!launch) {
      console.log(`FAIL ${row.id} cannot start inside the runner sandbox`);
      failed = 1;
      continue;
    }
    const sessionId = `mac_agent_${row.id}`;
    const project = join(root, `project-${row.id}`);
    const work = join(clawqlHome, "worktrees", sessionId);
    mkdirSync(project, { recursive: true });
    mkdirSync(join(clawqlHome, "worktrees"), { recursive: true });
    spawnSync("git", ["-c", "commit.gpgsign=false", "init"], { cwd: project });
    spawnSync("git", ["config", "user.email", "check@ontologiql.local"], { cwd: project });
    spawnSync("git", ["config", "user.name", "Ontologiql check"], { cwd: project });
    spawnSync("git", ["config", "commit.gpgsign", "false"], { cwd: project });
    writeFileSync(join(project, "README.md"), "base\n");
    spawnSync("git", ["add", "README.md"], { cwd: project });
    spawnSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], { cwd: project });
    spawnSync("git", ["worktree", "add", "-b", `ontologiql/mac-${row.id}`, work], { cwd: project });
    const gitDir = spawnSync("sed", ["-n", "s/^gitdir: //p", join(work, ".git")], {
      encoding: "utf8",
    }).stdout.trim();
    const commonDir = spawnSync("sh", ["-c", `cd "${gitDir}" && cd "$(cat commondir)" && pwd`], {
      encoding: "utf8",
    }).stdout.trim();
    const before = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).stdout.trim();
    const threadTempDir = sessionThreadTempDir(sessionId, launchEnv);
    const npmCacheDir = sessionNpmCacheDir(sessionId, launchEnv);
    const profile = buildRunnerAgentSeatbeltProfile({
      workDir: work,
      gitCommonDir: commonDir,
      sessionGitDir: gitDir,
      agentStateDirs: CONSOLE_RUNNER_AGENT_STATE_DIRS[row.id].map((dir) => join(homedir(), dir)),
      agentStateFiles: CONSOLE_RUNNER_AGENT_STATE_FILES[row.id].map((file) =>
        join(homedir(), file)
      ),
      otherAgentStateDirs: otherConsoleRunnerAgentStateDirs(row.id).map((dir) =>
        join(homedir(), dir)
      ),
      otherAgentStateFiles: otherConsoleRunnerAgentStateFiles(row.id).map((file) =>
        join(homedir(), file)
      ),
      threadTempDir,
      npmCacheDir,
      home: homedir(),
      clawqlHome: runnerHome(launchEnv),
    });
    const profilePath = join(root, `agent-${row.id}.sb`);
    writeFileSync(profilePath, profile);
    const gitEnv = agentGitEnv({
      gitDir,
      commonDir,
      workTree: work,
    });
    const extras = {
      ...launch.env,
      ...(row.id === "claude" ? claudeAuthEnv(launchEnv) : {}),
      ...gitEnv,
      TMPDIR: threadTempDir,
      TMP: threadTempDir,
      TEMP: threadTempDir,
      npm_config_cache: npmCacheDir,
    };
    const childEnv = filterAcpChildEnv(process.env, extras);
    const turn = await acpTurn(launch, work, profilePath, childEnv);
    const edited = existsSync(join(work, "mac-agent.txt"));
    const after = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).stdout.trim();
    if (turn.ok && edited && after && after !== before) {
      console.log(`PASS ${row.id} login, edit, and commit`);
    } else if (/keychain|not logged|login|unauthor/i.test(turn.detail)) {
      console.log(`FAIL ${row.id} could not log in: ${turn.detail}`);
      failed = 1;
    } else {
      console.log(`FAIL ${row.id} turn: ${turn.detail || "no edit or commit"}`);
      failed = 1;
    }
  }
  process.exit(failed);
}
