/** Stopping a real process with a signal, as Kubernetes does. */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SAVED = [...Array.from({ length: 10 }, (_, i) => `sign-in-${i}`), "invalid-token", "closed"];

let child: ChildProcess | undefined;
afterEach(() => {
  child?.kill("SIGKILL");
});

async function start(env: Record<string, string> = {}) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "console-stop-")), "saved.txt");
  const server = spawn(process.execPath, ["--import", "tsx", "test-utils/console-stop-server.ts"], {
    cwd: dashboardRoot,
    env: { PATH: process.env.PATH, NEXT_MANUAL_SIG_HANDLE: "true", TEST_SAVED_FILE: file, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = server;
  let log = "";
  server.stdout.on("data", (chunk) => (log += String(chunk)));
  server.stderr.on("data", (chunk) => (log += String(chunk)));
  const exited = new Promise<{ code: number | null; at: number }>((resolve) =>
    server.once("exit", (code) => resolve({ code, at: performance.now() }))
  );
  const deadline = Date.now() + 30_000;
  let port: string | undefined;
  while (!(port = /listening (\d+)/.exec(log)?.[1])) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error(`no start:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const url = `http://127.0.0.1:${port}`;
  return {
    get: (pathname: string, headers?: Record<string, string>) =>
      fetch(`${url}${pathname}`, { headers }),
    log: () => log,
    saved: () => readFileSync(file, "utf8").trim().split("\n"),
    /** Send the signal and wait for the exit, but not longer than `limitMs`. */
    stop: async (signal: NodeJS.Signals, limitMs: number) => {
      const from = performance.now();
      server.kill(signal);
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), limitMs));
      const exit = await Promise.race([exited, late]);
      if (!exit) throw new Error(`still running ${limitMs} ms after ${signal}`);
      return { code: exit.code, ms: exit.at - from };
    },
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("console stop", () => {
  it.each(["SIGTERM", "SIGINT"] as const)(
    "ends open streams, saves the queue and exits 0 on %s",
    async (signal) => {
      const server = await start();
      const stream = (await server.get("/stream")).text();
      expect((await server.stop(signal, 5_000)).code).toBe(0);
      expect(await stream).toContain(": open");
      expect(server.saved()).toEqual(SAVED);
    },
    40_000
  );

  it("lets a running request finish and refuses new ones", async () => {
    const server = await start();
    const running = server.get("/slow");
    await pause(200);
    const stopped = server.stop("SIGTERM", 8_000);
    await pause(200);
    const probe = await server.get("/api/healthz");
    expect(probe.status).toBe(503);
    expect(probe.headers.get("retry-after")).toBe("1");
    expect(await (await server.get("/", { accept: "text/html" })).text()).toContain("Reload");
    expect(await (await running).text()).toBe("finished");
    expect((await stopped).code).toBe(0);
    expect(server.saved()).toEqual(SAVED);
  }, 40_000);

  it("cuts off a request that never ends, and still saves and exits 0", async () => {
    const server = await start({ CLAWQL_SHUTDOWN_GRACE_SECONDS: "10" });
    const never = server.get("/never").catch(() => "cut off");
    await pause(200);
    const exit = await server.stop("SIGTERM", 8_000);
    expect(exit.code).toBe(0);
    expect(exit.ms).toBeGreaterThan(2_000);
    expect(exit.ms).toBeLessThan(5_000);
    expect(await never).toBe("cut off");
    expect(server.log()).toContain("1 request(s) did not finish");
    expect(server.saved()).toEqual(SAVED);
  }, 40_000);

  it("exits at once on a second signal", async () => {
    const server = await start();
    void server.get("/never").catch(() => undefined);
    await pause(200);
    void server.stop("SIGTERM", 60_000).catch(() => undefined);
    await pause(200);
    const exit = await server.stop("SIGTERM", 2_000);
    expect(exit).toMatchObject({ code: 143 });
    expect(exit.ms).toBeLessThan(1_000);
  }, 40_000);

  it("names a queue that cannot be saved in time, and exits 1", async () => {
    const server = await start({ CLAWQL_SHUTDOWN_GRACE_SECONDS: "10", TEST_STUCK: "1" });
    await server.get("/");
    expect((await server.stop("SIGTERM", 6_000)).code).toBe(1);
    expect(server.log()).toContain("test audit queue");
    expect(server.saved()).toEqual(SAVED);
  }, 40_000);
});
