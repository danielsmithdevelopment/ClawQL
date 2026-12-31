import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  finishBeforeProcessStop,
  onProcessStop,
  onProcessStopOrSignal,
  processStopLimits,
  resetProcessStopForTests,
  runProcessStopPhaseEffect,
  takeOverProcessStop,
} from "./process-stop.js";

const run = (phase: "begin" | "flush" | "close", limitMs = 1_000) =>
  Effect.runPromise(runProcessStopPhaseEffect(phase, limitMs));

afterEach(() => {
  resetProcessStopForTests();
  vi.restoreAllMocks();
});

describe("process stop tasks", () => {
  it("runs only the tasks of the phase, and none that was removed", async () => {
    const ran: string[] = [];
    onProcessStop("flush", "a", () => ran.push("a"));
    onProcessStop("close", "b", () => ran.push("b"));
    onProcessStop("flush", "c", () => ran.push("c"))();
    expect(await run("flush")).toEqual([]);
    expect(ran).toEqual(["a"]);
  });

  it("names tasks that fail or take too long, and still runs the others", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let saved = false;
    onProcessStop("flush", "broken", () => Promise.reject(new Error("disk refused")));
    onProcessStop("flush", "stuck", () => new Promise(() => undefined));
    onProcessStop("flush", "good", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      saved = true;
    });
    expect(await run("flush", 100)).toEqual(["broken", "stuck"]);
    expect(saved).toBe(true);
    expect(errors.mock.calls.flat().join("\n")).toContain("disk refused");
  });

  it("waits in the flush phase for background work, also work added meanwhile", async () => {
    const sent: string[] = [];
    const send = (name: string) =>
      new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() => void sent.push(name));
    void finishBeforeProcessStop(send("first").then(() => finishBeforeProcessStop(send("second"))));
    void finishBeforeProcessStop(Promise.reject(new Error("refused"))).catch(() => undefined);
    expect(await run("flush")).toEqual([]);
    expect(sent).toEqual(["first", "second"]);
  });

  it("leaves signals to a host that took over", async () => {
    const before = process.listeners("SIGTERM");
    const ran: string[] = [];
    onProcessStopOrSignal("close", "database", () => ran.push("closed"));
    const [listener] = process.listeners("SIGTERM").filter((each) => !before.includes(each));
    expect(listener).toBeDefined();

    takeOverProcessStop();
    listener!("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toEqual([]);

    resetProcessStopForTests();
    onProcessStopOrSignal("close", "database", () => ran.push("closed"));
    listener!("SIGTERM");
    await vi.waitFor(() => expect(ran).toEqual(["closed"]));
  });
});

describe("processStopLimits", () => {
  it.each([
    [undefined, { totalMs: 25_000, requestsMs: 17_000 }],
    ["not a number", { totalMs: 25_000, requestsMs: 17_000 }],
    ["120", { totalMs: 115_000, requestsMs: 107_000 }],
    ["10", { totalMs: 5_000, requestsMs: 3_000 }],
    ["4", { totalMs: 2_000, requestsMs: 1_200 }],
  ])("for a grace period of %s seconds", (CLAWQL_SHUTDOWN_GRACE_SECONDS, limits) => {
    expect(processStopLimits({ CLAWQL_SHUTDOWN_GRACE_SECONDS })).toEqual(limits);
  });
});
