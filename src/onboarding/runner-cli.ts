/**
 * `ontologiql runner` — pair this computer and keep an outbound channel open.
 * The pairing token is stored with mode 0600 and is never printed.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertProjectFolderAllowed,
  clearRunnerCredentials,
  newProjectId,
  projectDisplayName,
  readRunnerCredentials,
  readRunnerProjects,
  runnerHome,
  runCloudClient,
  writeRunnerCredentials,
  writeRunnerProjects,
  RunnerDisconnectedError,
} from "clawql-agents";
import { PRODUCT_CLOUD_ORIGIN } from "clawql-core";

export const RUNNER_HELP = `ontologiql runner pair --code <code> [--url https://cloud.ontologiql.com] [--label <name>]
ontologiql runner up [--background] [--no-sandbox]
ontologiql runner status
ontologiql runner projects add <folder> | list | remove <id>
ontologiql runner unpair`;

const RUNNER_VERSION = "8.0.0";
const LAUNCH_LABEL = "com.ontologiql.runner";

function runnerPlatform(): "darwin" | "linux" | null {
  const current = platform();
  if (current === "darwin" || current === "linux") return current;
  return null;
}

function launchAgentsDir(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_RUNNER_LAUNCH_AGENTS_DIR?.trim() || join(homedir(), "Library", "LaunchAgents");
}

function launchAgentPath(env: NodeJS.ProcessEnv): string {
  return join(launchAgentsDir(env), `${LAUNCH_LABEL}.plist`);
}

function cliEntry(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "cli.js");
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function writeLaunchAgent(env: NodeJS.ProcessEnv = process.env): string {
  const dir = launchAgentsDir(env);
  mkdirSync(dir, { recursive: true });
  const pathValue = xmlEscape(env.PATH ?? process.env.PATH ?? "/usr/bin:/bin");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(process.execPath)}</string>
    <string>${xmlEscape(cliEntry())}</string>
    <string>runner</string>
    <string>up</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${pathValue}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>Crashed</key>
    <true/>
  </dict>
</dict>
</plist>
`;
  const path = launchAgentPath(env);
  writeFileSync(path, plist);
  return path;
}

export function startLaunchAgent(env: NodeJS.ProcessEnv = process.env): void {
  if (platform() !== "darwin" || env.CLAWQL_RUNNER_LAUNCH_AGENTS_DIR) return;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid == null) return;
  spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCH_LABEL}`], { stdio: "ignore" });
  const loaded = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, launchAgentPath(env)], {
    stdio: "ignore",
  });
  if (loaded.status !== 0) {
    throw new Error("The runner login item was saved, but it did not start.");
  }
}

function runnerPidPath(env: NodeJS.ProcessEnv): string {
  return join(runnerHome(env), "runner", "runner.pid");
}

function writeRunnerPid(env: NodeJS.ProcessEnv): void {
  const path = runnerPidPath(env);
  mkdirSync(join(runnerHome(env), "runner"), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${process.pid}\n`, { mode: 0o600 });
}

function stopRunningRunner(env: NodeJS.ProcessEnv): void {
  const path = runnerPidPath(env);
  if (!existsSync(path)) return;
  const pid = Number(readFileSync(path, "utf8").trim());
  rmSync(path);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // The process already stopped.
  }
}

export function removeLaunchAgent(env: NodeJS.ProcessEnv = process.env): void {
  if (platform() === "darwin" && !env.CLAWQL_RUNNER_LAUNCH_AGENTS_DIR) {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid != null) {
      spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCH_LABEL}`], { stdio: "ignore" });
    }
  }
  const path = launchAgentPath(env);
  if (existsSync(path)) rmSync(path);
}

async function runDarwinSandboxProbe(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (platform() !== "darwin") return true;
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { buildRunnerAgentSeatbeltProfile, sandboxExecArgv } = await import("clawql-sandbox");
  const home = env.CLAWQL_HOME?.trim() || join(homedir(), ".ClawQL");
  const work = mkdtempSync(join(tmpdir(), "ontologiql-sandbox-"));
  mkdirSync(join(home, "runner"), { recursive: true });
  const denied = join(home, "runner", "probe-denied.txt");
  writeFileSync(denied, "secret\n");
  const profile = buildRunnerAgentSeatbeltProfile({
    workDir: work,
    gitCommonDir: work,
    sessionGitDir: work,
    agentStateDirs: [],
    home: homedir(),
    clawqlHome: home,
  });
  const profilePath = join(home, "runner", "probe.sb");
  writeFileSync(profilePath, profile);
  const readDenied = spawnSync(
    "sandbox-exec",
    sandboxExecArgv(profilePath, {}, "/bin/cat", [denied]),
    { encoding: "utf8" }
  );
  const writeOutside = spawnSync(
    "sandbox-exec",
    sandboxExecArgv(profilePath, {}, "/usr/bin/touch", [
      join(homedir(), "Desktop", "ontologiql-probe"),
    ]),
    { encoding: "utf8" }
  );
  const writeInside = spawnSync(
    "sandbox-exec",
    sandboxExecArgv(profilePath, {}, "/usr/bin/touch", [join(work, "ok")]),
    { encoding: "utf8" }
  );
  return readDenied.status !== 0 && writeOutside.status !== 0 && writeInside.status === 0;
}

export async function runRunnerCli(input: {
  readonly subcmd: string | undefined;
  readonly rest: readonly string[];
  readonly flags: Record<string, string | boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Promise<number> {
  const env = input.env ?? process.env;
  const sub = input.subcmd ?? "";
  if (!sub || sub === "help" || input.flags.help === true) {
    console.log(RUNNER_HELP);
    return 0;
  }

  if (sub === "pair") {
    const code = typeof input.flags.code === "string" ? input.flags.code.trim() : "";
    const url =
      (typeof input.flags.url === "string" && input.flags.url.trim()) || PRODUCT_CLOUD_ORIGIN;
    const label = (typeof input.flags.label === "string" && input.flags.label.trim()) || hostname();
    const hostPlatform = runnerPlatform();
    if (!code || !hostPlatform) {
      console.error(
        "Usage: ontologiql runner pair --code <code> [--url https://cloud.ontologiql.com] [--label <name>]"
      );
      return 1;
    }
    const parsed = new URL(url);
    const loopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
      console.error("The runner accepts only https cloud addresses.");
      return 1;
    }
    const fetchImpl = input.fetchImpl ?? fetch;
    const response = await fetchImpl(new URL("/api/runner/v1/pair", parsed), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        label,
        platform: hostPlatform,
        runnerVersion: RUNNER_VERSION,
      }),
    });
    if (!response.ok) {
      console.error("Pairing failed");
      return 1;
    }
    const body = (await response.json()) as { runnerId?: string; token?: string };
    if (!body.runnerId || !body.token) {
      console.error("Pairing failed");
      return 1;
    }
    writeRunnerCredentials({ runnerId: body.runnerId, token: body.token, url, label }, env);
    console.log(`Paired this computer as ${label}.`);
    return 0;
  }

  if (sub === "status") {
    const credentials = readRunnerCredentials(env);
    if (!credentials) {
      console.log("This computer is not paired.");
      return 0;
    }
    console.log(`Paired as ${credentials.label || credentials.runnerId}.`);
    console.log(`Cloud: ${credentials.url}`);
    return 0;
  }

  if (sub === "projects") {
    const action = input.rest[0] ?? "list";
    const projects = readRunnerProjects(env);
    if (action === "list") {
      if (projects.length === 0) console.log("No projects.");
      for (const project of projects) {
        console.log(`${project.id}  ${projectDisplayName(project.folder)}`);
      }
      return 0;
    }
    if (action === "add") {
      const folder = input.rest[1];
      if (!folder) {
        console.error("Usage: ontologiql runner projects add <folder>");
        return 1;
      }
      try {
        const real = assertProjectFolderAllowed(folder, env);
        const id = newProjectId();
        writeRunnerProjects([...projects, { id, folder: real }], env);
        console.log(`${id}  ${projectDisplayName(real)}`);
        return 0;
      } catch (error) {
        console.error(error instanceof Error ? error.message : "That folder cannot be a project.");
        return 1;
      }
    }
    if (action === "remove") {
      const id = input.rest[1];
      if (!id) {
        console.error("Usage: ontologiql runner projects remove <id>");
        return 1;
      }
      writeRunnerProjects(
        projects.filter((project) => project.id !== id),
        env
      );
      console.log(`Removed ${id}.`);
      return 0;
    }
    console.error("Usage: ontologiql runner projects add <folder> | list | remove <id>");
    return 1;
  }

  if (sub === "unpair") {
    removeLaunchAgent(env);
    stopRunningRunner(env);
    clearRunnerCredentials(env);
    console.log("This computer is no longer paired.");
    return 0;
  }

  if (sub === "up") {
    const credentials = readRunnerCredentials(env);
    if (!credentials) {
      console.error("This computer is not paired. Run `ontologiql runner pair` first.");
      return 1;
    }
    if (platform() === "linux" && input.flags.noSandbox !== true) {
      console.error("On Linux there is no sandbox yet. Start with --no-sandbox.");
      return 1;
    }
    if (platform() === "darwin" && input.flags.noSandbox !== true) {
      const probe = await runDarwinSandboxProbe(env);
      if (!probe) {
        console.error("The sandbox check failed. Agents will not start.");
        return 1;
      }
    }
    if (input.flags.noSandbox === true) env.CLAWQL_RUNNER_NO_SANDBOX = "1";
    if (input.flags.background === true) {
      if (platform() === "darwin" || env.CLAWQL_RUNNER_LAUNCH_AGENTS_DIR) {
        writeLaunchAgent(env);
        startLaunchAgent(env);
        console.log(`Runner started (${LAUNCH_LABEL}).`);
        return 0;
      }
      const child = spawn(process.execPath, [cliEntry(), "runner", "up"], {
        detached: true,
        stdio: "ignore",
        env,
      });
      child.unref();
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (child.exitCode != null || child.pid == null) {
        console.error("Runner did not stay running.");
        return 1;
      }
      try {
        process.kill(child.pid, 0);
      } catch {
        console.error("Runner did not stay running.");
        return 1;
      }
      mkdirSync(join(runnerHome(env), "runner"), { recursive: true, mode: 0o700 });
      writeFileSync(runnerPidPath(env), `${child.pid}\n`, { mode: 0o600 });
      console.log("Runner started in the background.");
      return 0;
    }
    writeRunnerPid(env);
    try {
      await runCloudClient({
        credentials,
        env,
        runnerVersion: RUNNER_VERSION,
        fetchImpl: input.fetchImpl,
      });
      return 0;
    } catch (error) {
      if (error instanceof RunnerDisconnectedError) {
        console.error(error.message);
        return 1;
      }
      console.error(error instanceof Error ? error.message : "Runner stopped.");
      return 1;
    }
  }

  console.error(RUNNER_HELP);
  return 1;
}
