import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluateOps09Slos, percentile, summarizeLatencies } from "./t31-ops09-load.mjs";

describe("T31 OPS-09 load harness math & SLO gates", () => {
  it("computes accurate p50/p95/p99 percentiles", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(samples, 50), 50);
    assert.equal(percentile(samples, 95), 95);
    assert.equal(percentile(samples, 99), 99);
    const summary = summarizeLatencies(samples);
    assert.equal(summary.count, 100);
    assert.equal(summary.minMs, 1);
    assert.equal(summary.maxMs, 100);
    assert.equal(summary.p95Ms, 95);
  });

  it("passes when all OPS-09 targets are met and fails when runner poll > 35s, chat TTFE > 2s, or Phase 1 breaches", () => {
    const passing = {
      config: { users: 50, rps: 20, runners: 200, terminals: 20, streams: 100 },
      phase1: {
        errorRate: 0,
        console: { p95Ms: 42 },
        gateway: { p95Ms: 18 },
        audit: { expectedCalls: 600, entries: 600, chainVerified: true },
      },
      phase2: { connectedRunners: 200, errorRate: 0, latency: { maxMs: 26_100 } },
      phase3: { openTerminals: 20, errorRate: 0 },
      phase4: { activeStreams: 100, errorRate: 0, ttfe: { maxMs: 850 } },
    };
    assert.deepEqual(evaluateOps09Slos(passing), { ok: true, failures: [] });

    const failing = {
      ...passing,
      phase1: {
        errorRate: 0.01,
        console: { p95Ms: 520 },
        gateway: { p95Ms: 310 },
        audit: { expectedCalls: 600, entries: 599, chainVerified: false },
      },
      phase2: { connectedRunners: 200, errorRate: 0, latency: { maxMs: 35_001 } },
      phase4: { activeStreams: 100, errorRate: 0, ttfe: { maxMs: 2_001 } },
    };
    const res = evaluateOps09Slos(failing);
    assert.equal(res.ok, false);
    assert.equal(res.failures.length, 7);
    assert.ok(res.failures.some((f) => f.includes("35000ms")));
    assert.ok(res.failures.some((f) => f.includes("2000ms")));
  });
});
