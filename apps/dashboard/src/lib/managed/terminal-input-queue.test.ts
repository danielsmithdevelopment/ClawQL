import { describe, expect, it } from "vitest";

import {
  applyTerminalSeqSnapshot,
  createTerminalInputQueue,
  createTerminalSeqStreamState,
} from "@/lib/managed/terminal-input-queue";

describe("terminal input queue and monotonic seq stream", () => {
  it("delivers 200 fast keystrokes in exact order with at most 1 in-flight request under randomized latency", async () => {
    const received: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let callCount = 0;

    // Deterministic PRNG so latencies deliberately vary across requests (2..25 ms).
    let seed = 42;
    const nextDelayMs = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return 2 + (seed % 24);
    };

    const queue = createTerminalInputQueue({
      send: async (batch) => {
        callCount += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, nextDelayMs()));
        received.push(batch);
        inFlight -= 1;
      },
    });

    const expectedChars: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const ch = String.fromCharCode(33 + (i % 90));
      expectedChars.push(ch);
      queue.enqueue(ch);
      if (i % 25 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    await queue.flush();

    expect(maxInFlight).toBe(1);
    expect(received.join("")).toBe(expectedChars.join(""));
    expect(received.join("").length).toBe(200);
    // Fast keystrokes typed while a request is in flight are coalesced.
    expect(callCount).toBeLessThan(200);
  });

  it("splits oversized batches without corrupting multi-byte UTF-8 or surrogate pairs", async () => {
    const batches: string[] = [];
    const queue = createTerminalInputQueue({
      maxBatchBytes: 16,
      send: async (batch) => {
        batches.push(batch);
      },
    });
    const text = "日本語 café 🚀🚀 hello";
    queue.enqueue(text);
    await queue.flush();

    expect(batches.length).toBeGreaterThan(1);
    expect(batches.join("")).toBe(text);
    for (const batch of batches) {
      expect(new TextEncoder().encode(batch).byteLength).toBeLessThanOrEqual(16);
      expect(batch).not.toContain("\ufffd");
    }
  });

  it("continues rendering chunks strictly by monotonic seq past the 256 KiB scrollback cap without freezing", () => {
    const state = createTerminalSeqStreamState();
    const rendered: string[] = [];
    const write = (data: string) => rendered.push(data);

    // Push 320 KiB across 80 numbered 4 KiB chunks (exceeding 256,000 char cap).
    const chunkSize = 4_096;
    for (let seq = 1; seq <= 80; seq += 1) {
      const marker = `[chunk-${seq}]`;
      const data = marker + "x".repeat(chunkSize - marker.length);
      applyTerminalSeqSnapshot(
        state,
        {
          ptyId: "pty_long_run",
          seq,
          chunks: [{ seq, data }],
          scrollback: data,
          incremental: true,
        },
        write
      );
    }

    // Replaying an already-seen seq is ignored (idempotent).
    applyTerminalSeqSnapshot(
      state,
      {
        ptyId: "pty_long_run",
        seq: 80,
        chunks: [{ seq: 80, data: "duplicate-must-not-render" }],
        scrollback: "duplicate-must-not-render",
        incremental: true,
      },
      write
    );

    // New chunk #81 past 320 KiB renders immediately!
    applyTerminalSeqSnapshot(
      state,
      {
        ptyId: "pty_long_run",
        seq: 81,
        chunks: [{ seq: 81, data: "AFTER_320K_ALIVE\n" }],
        scrollback: "AFTER_320K_ALIVE\n",
        incremental: true,
      },
      write
    );

    const total = rendered.join("");
    expect(total.length).toBeGreaterThan(320_000);
    expect(total).toContain("[chunk-1]");
    expect(total).toContain("[chunk-65]");
    expect(total).toContain("[chunk-80]");
    expect(total).toContain("AFTER_320K_ALIVE\n");
    expect(total).not.toContain("duplicate-must-not-render");
    expect(state.lastSeq).toBe(81);
  });
});
