/**
 * Fixed golden vectors for encodeCanonicalCbor — run under Node and Bun in CI.
 * Do not regenerate `testdata/cbor-canonical-goldens.json` without an explicit review.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_GENESIS_PREV_HASH } from "./entry.js";
import { sealHashChainRecord } from "./seal.js";
import { encodeCanonicalCbor, stripUndefinedDeep } from "./serialization.js";

const here = dirname(fileURLToPath(import.meta.url));
const goldens = JSON.parse(
  readFileSync(join(here, "..", "testdata", "cbor-canonical-goldens.json"), "utf8")
) as {
  vectors: { name: string; hex: string; sha256: string; byteLength: number }[];
  sealedGenesis: { hash: string; chainIndex: number; id: string };
};

const byName = Object.fromEntries(goldens.vectors.map((v) => [v.name, v]));

describe("encodeCanonicalCbor fixed goldens (Node + Bun)", () => {
  it("runtime is Node or Bun", () => {
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    const isNode = typeof process.versions.node === "string";
    expect(isBun || isNode).toBe(true);
  });

  it("genesis-session matches committed hex + sha256", () => {
    const payload = stripUndefinedDeep({
      id: "00000000-0000-7000-8000-000000000001",
      prevHash: WORM_GENESIS_PREV_HASH,
      chainIndex: 0,
      writtenAt: "2026-01-01T00:00:00.000Z",
      type: "SESSION_START",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "s1",
      metadata: { z: 1, a: 2 },
    });
    const bytes = encodeCanonicalCbor(payload);
    const g = byName["genesis-session"]!;
    expect(bytes.length).toBe(g.byteLength);
    expect(Buffer.from(bytes).toString("hex")).toBe(g.hex);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(g.sha256);
  });

  it("human-decision matches committed hex", () => {
    const payload = stripUndefinedDeep({
      id: "00000000-0000-7000-8000-0000000000aa",
      prevHash: "0".repeat(64),
      chainIndex: 3,
      writtenAt: "2026-11-24T12:00:00.000Z",
      type: "HUMAN_DECISION_REQUESTED",
      timestamp: "2026-11-24T12:00:00.000Z",
      sessionId: "pending-execute",
      metadata: { executionId: "pex_test", riskLevel: "high" },
    });
    const bytes = encodeCanonicalCbor(payload);
    const g = byName["human-decision"]!;
    expect(Buffer.from(bytes).toString("hex")).toBe(g.hex);
  });

  it("float-and-neg preferred half-float matches committed hex", () => {
    const bytes = encodeCanonicalCbor({
      chainIndex: 23,
      n: -1,
      f: 1.5,
      flag: true,
      empty: null,
    });
    const g = byName["float-and-neg"]!;
    expect(Buffer.from(bytes).toString("hex")).toBe(g.hex);
  });

  it("sealHashChainRecord genesis hash matches golden", async () => {
    const sealed = await Effect.runPromise(
      sealHashChainRecord({
        prev: null,
        body: {
          id: "00000000-0000-7000-8000-000000000001",
          writtenAt: "2026-01-01T00:00:00.000Z",
          type: "SESSION_START",
          timestamp: "2026-01-01T00:00:00.000Z",
          sessionId: "s1",
          metadata: { a: 2, z: 1 },
        },
      })
    );
    expect(sealed.hash).toBe(goldens.sealedGenesis.hash);
    expect(sealed.chainIndex).toBe(0);
  });

  it("two seals with different ids never share a hash", async () => {
    const base = {
      writtenAt: "2026-01-01T00:00:00.000Z",
      type: "HUMAN_DECISION_REQUESTED" as const,
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "s1",
      metadata: { executionId: "pex_same" },
    };
    const a = await Effect.runPromise(
      sealHashChainRecord({
        prev: null,
        body: { ...base, id: "00000000-0000-7000-8000-000000000001" },
      })
    );
    const b = await Effect.runPromise(
      sealHashChainRecord({
        prev: null,
        body: { ...base, id: "00000000-0000-7000-8000-000000000002" },
      })
    );
    expect(a.hash).not.toBe(b.hash);
  });
});
