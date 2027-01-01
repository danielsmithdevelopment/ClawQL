/** Starts the real HTTP gateway (`src/server-http.ts`) in its own process, for tests. */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

export const MCP_ACCEPT = "application/json, text/event-stream";

export type GatewayExit = { code: number | null; signal: string | null; at: number };

export type GatewayProcess = {
  readonly child: ChildProcess;
  readonly baseUrl: string;
  readonly home: string;
  readonly apiKey: string;
  readonly exited: Promise<GatewayExit>;
  readonly log: () => string;
  /** POST a JSON-RPC message to `/mcp` with the valid key unless `headers` says otherwise. */
  readonly mcp: (
    body: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal
  ) => Promise<Response>;
  readonly kill: () => Promise<void>;
};

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function startGatewayProcess(
  options: {
    readonly env?: Record<string, string>;
    /** Modules loaded before the gateway (`--import`). */
    readonly preload?: readonly string[];
  } = {}
): Promise<GatewayProcess> {
  const home = options.env?.CLAWQL_HOME ?? mkdtempSync(join(tmpdir(), "clawql-gateway-process-"));
  const port = await freePort();
  const apiKey = "gateway-process-test-key";
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      ...(options.preload ?? []).flatMap((file) => ["--import", file]),
      "src/server-http.ts",
    ],
    {
      cwd: repoRoot,
      // Only what is named here, so a developer's own settings cannot change the result.
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAWQL_HOME: home,
        CLAWQL_OBSIDIAN_VAULT_PATH: home,
        CLAWQL_BUNDLED_OFFLINE: "1",
        CLAWQL_CATALOG_SQLITE: "0",
        CLAWQL_AUTH_MODE: "apiKey",
        CLAWQL_API_KEY: apiKey,
        CLAWQL_SECRET_STORE: "memory",
        CLAWQL_WORM_REMOTE: "memory",
        CLAWQL_HTTP_SKIP_PAYMENTS: "1",
        MCP_HOST: "127.0.0.1",
        PORT: String(port),
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));
  const exited = new Promise<GatewayExit>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal, at: performance.now() }))
  );
  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  };
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (!log.includes("Streamable HTTP MCP listening")) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
      await kill();
      throw new Error(`gateway did not start:\n${log.slice(-4_000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return {
    child,
    baseUrl,
    home,
    apiKey,
    exited,
    log: () => log,
    mcp: (body, headers = {}, signal) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          accept: MCP_ACCEPT,
          authorization: `Bearer ${apiKey}`,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    kill,
  };
}
