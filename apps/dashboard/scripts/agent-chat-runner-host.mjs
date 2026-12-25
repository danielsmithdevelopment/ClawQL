/**
 * Detached console runner host. Survives a console restart.
 * Requires CLAWQL_AGENT_CHAT_RUNNER_TOKEN. Binds loopback unless CLAWQL_AGENT_CHAT_RUNNER_BIND is set.
 */
import {
  createConsoleRunnerServer,
  resolveConsoleRunnerBindHost,
  resolveConsoleRunnerLaunch,
  resolveHostedChromiumPath,
} from "clawql-agents";

const token = process.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN?.trim() ?? "";
if (!token) {
  console.error("CLAWQL_AGENT_CHAT_RUNNER_TOKEN is required");
  process.exit(1);
}

const host = resolveConsoleRunnerBindHost(process.env);
const port = Number(process.env.CLAWQL_AGENT_CHAT_RUNNER_PORT ?? "") || 7734;
const { server } = createConsoleRunnerServer({
  hostLabel: process.env.CLAWQL_AGENT_CHAT_RUNNER_HOST_LABEL?.trim() || undefined,
  authToken: token,
  env: process.env,
  resolveLaunch: (codingAgent, orgId) =>
    resolveConsoleRunnerLaunch(codingAgent, orgId, process.env),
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
