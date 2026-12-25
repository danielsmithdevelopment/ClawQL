/**
 * Outbound connection from a paired computer to Ontologiql Cloud.
 * The computer connects out. The cloud never connects in.
 */
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  type SessionEnvelope,
} from "./session-protocol.js";
import { createConsoleRunnerCore } from "./session-core.js";
import { listConsoleRunnerAgentAvailability, resolveConsoleRunnerLaunch } from "./launch-table.js";
import { projectDisplayName, runnerHome } from "./customer-workspace.js";
import {
  enqueueOutbox,
  listOutbox,
  readFinishedCommands,
  readRunnerProjects,
  readRunningSessions,
  removeOutbox,
  writeFinishedCommands,
  writeRunningSessions,
  type RunnerCredentials,
} from "./runner-files.js";

export const RUNNER_DISCONNECTED =
  "This computer was disconnected. Run `ontologiql runner pair` again.";

export type CloudClientOptions = {
  readonly credentials: RunnerCredentials;
  readonly env?: NodeJS.ProcessEnv;
  readonly runnerVersion: string;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly allowLoopbackHttp?: boolean;
};

export class RunnerDisconnectedError extends Error {
  constructor() {
    super(RUNNER_DISCONNECTED);
    this.name = "RunnerDisconnectedError";
  }
}

function assertCloudUrl(url: string, allowLoopbackHttp: boolean): URL {
  const parsed = new URL(url);
  const loopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol === "https:") return parsed;
  if (allowLoopbackHttp && parsed.protocol === "http:" && loopback) return parsed;
  throw new Error("The runner accepts only https cloud addresses.");
}

function backoffMs(attempt: number): number {
  const steps = [1000, 2000, 4000, 8000, 16000, 30000];
  const base = steps[Math.min(attempt, steps.length - 1)] ?? 30000;
  return Math.min(30000, base + Math.floor(Math.random() * 250));
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true }
    );
  });
}

export async function runCloudClient(options: CloudClientOptions): Promise<void> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line: string) => console.error(line));
  const base = assertCloudUrl(options.credentials.url, options.allowLoopbackHttp ?? true);
  const finished = new Set(readFinishedCommands(env));
  const running = readRunningSessions(env);

  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${options.credentials.token}`,
    "content-type": "application/json",
  });

  const request = async (path: string, init: RequestInit): Promise<Response> => {
    const response = await fetchImpl(new URL(path, base), init);
    if (response.status === 401) throw new RunnerDisconnectedError();
    return response;
  };

  const postEvents = async (envelopes: SessionEnvelope[]): Promise<void> => {
    if (envelopes.length === 0) return;
    let attempt = 0;
    while (!options.signal?.aborted) {
      try {
        const response = await request("/api/runner/v1/events", {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ envelopes }),
        });
        if (response.status === 503 || response.status >= 500) {
          throw new Error("channel unavailable");
        }
        if (response.status === 409) {
          throw new Error("event gap");
        }
        if (!response.ok) {
          throw new Error(`events ${response.status}`);
        }
        return;
      } catch (error) {
        if (error instanceof RunnerDisconnectedError) throw error;
        await sleep(backoffMs(attempt), options.signal);
        attempt += 1;
      }
    }
  };

  const flushOutbox = async (): Promise<void> => {
    const rows = listOutbox(env);
    if (rows.length === 0) return;
    const envelopes = rows.map((row) => decodeSessionEnvelopeSync(JSON.parse(row.body)));
    await postEvents(envelopes);
    for (const row of rows) removeOutbox(row.name, env);
  };

  const projects = readRunnerProjects(env);
  const core = createConsoleRunnerCore({
    env: { ...env, CLAWQL_HOME: env.CLAWQL_HOME?.trim() || runnerHome(env) },
    hostLabel: options.credentials.label || undefined,
    workspaceMode: "customer",
    resolveLaunch: (agent, orgId) => resolveConsoleRunnerLaunch(agent, orgId, env),
    resolveProjectFolder: (projectId) =>
      readRunnerProjects(env).find((project) => project.id === projectId)?.folder ?? null,
    emit: (envelope) => {
      enqueueOutbox(envelope, env);
      const current = readRunningSessions(env);
      if (envelope.event.type === "session.started") {
        current[envelope.sessionId] = { seq: envelope.seq };
      } else if (current[envelope.sessionId]) {
        current[envelope.sessionId] = { seq: envelope.seq };
      }
      if (envelope.event.type === "session.status" && envelope.event.status === "done") {
        delete current[envelope.sessionId];
      }
      writeRunningSessions(current, env);
    },
  });

  for (const [sessionId, row] of Object.entries(running)) {
    enqueueOutbox(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "runner_to_console",
        sessionId,
        seq: row.seq + 1,
        at: new Date().toISOString(),
        event: {
          type: "session.error",
          code: "runner_restarted",
          message: "The runner restarted. This session did not continue.",
          retryable: false,
        },
      },
      env
    );
  }
  writeRunningSessions({}, env);

  let attempt = 0;
  while (!options.signal?.aborted) {
    try {
      const agents = await listConsoleRunnerAgentAvailability(env);
      const hello = await request("/api/runner/v1/hello", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          capabilities: {
            agents,
            projects: projects.map((project) => ({
              id: project.id,
              name: projectDisplayName(project.folder),
            })),
            sandbox: "none",
            localModel: null,
            runnerVersion: options.runnerVersion,
            protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          },
        }),
      });
      if (hello.status === 503) throw new Error("hello unavailable");
      if (!hello.ok) throw new Error(`hello ${hello.status}`);
      await flushOutbox();
      attempt = 0;

      let ack = 0;
      while (!options.signal?.aborted) {
        await flushOutbox();
        const commands = await request(`/api/runner/v1/commands?ack=${ack}`, {
          method: "GET",
          headers: { authorization: `Bearer ${options.credentials.token}` },
        });
        if (commands.status === 503) throw new Error("commands unavailable");
        if (!commands.ok) throw new Error(`commands ${commands.status}`);
        const body = (await commands.json()) as {
          commands?: { seq: number; commandId: string; envelope: unknown }[];
        };
        for (const command of body.commands ?? []) {
          ack = Math.max(ack, command.seq);
          if (finished.has(command.commandId)) continue;
          const envelope = decodeSessionEnvelopeSync(command.envelope);
          const session = core.sessions.get(envelope.sessionId);
          const orgId =
            envelope.event.type === "session.start" ? envelope.event.orgId : (session?.orgId ?? "");
          await core.handle(envelope, orgId);
          finished.add(command.commandId);
          writeFinishedCommands([...finished], env);
          await flushOutbox();
        }
      }
    } catch (error) {
      if (error instanceof RunnerDisconnectedError) {
        log(RUNNER_DISCONNECTED);
        throw error;
      }
      if (options.signal?.aborted) return;
      await sleep(backoffMs(attempt), options.signal);
      attempt += 1;
    }
  }
}
