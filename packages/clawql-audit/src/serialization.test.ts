import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import cbor from "cbor";
import {
  DEFAULT_CBOR_CHAIN_METADATA,
  LEGACY_JSON_CHAIN_METADATA,
  MemoryBackend,
  WORMAuditTrail,
  deserializeWormEntry,
  encodeCanonicalCbor,
  formatAtIndex,
  recomputeEntryHash,
  resolveChainMetadata,
  sealHashChainRecord,
  serializeWormEntry,
  stripUndefinedDeep,
  WORM_GENESIS_PREV_HASH,
} from "./index.js";

const trailDefaults = {
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
} as const;

describe("WormSerialization", () => {
  it("encodeCanonicalCbor matches Node cbor.encodeCanonical when the host cbor works", () => {
    // Bun's cbor.encodeCanonical is broken (map header only) — fixed goldens live in
    // cbor-goldens.test.ts and run under Bun in CI. Here we only compare when Node cbor works.
    const probe = Buffer.from(cbor.encodeCanonical({ a: 1 }));
    if (probe.length < 3) {
      expect(encodeCanonicalCbor({ id: "a", n: 1 }).length).toBeGreaterThan(3);
      return;
    }
    const samples: unknown[] = [
      {
        id: "00000000-0000-7000-8000-000000000001",
        prevHash: WORM_GENESIS_PREV_HASH,
        chainIndex: 0,
        writtenAt: "2026-01-01T00:00:00.000Z",
        type: "SESSION_START",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: "s1",
        metadata: { z: 1, a: 2 },
      },
      { chainIndex: 23, n: -1, f: 1.5, flag: true, empty: null },
      stripUndefinedDeep({ a: 1, b: undefined, c: { d: undefined, e: 2 } }),
    ];
    for (const sample of samples) {
      const ours = Buffer.from(encodeCanonicalCbor(sample));
      const theirs = Buffer.from(cbor.encodeCanonical(sample));
      expect(ours.equals(theirs), `mismatch for ${JSON.stringify(sample)}`).toBe(true);
    }
  });

  it("C5: -0 seals as integer 0 (differs from Node cbor.encodeCanonical)", () => {
    // Number.isInteger(-0) is true, so our encoder emits unsigned 0 (0x00).
    const ours = Buffer.from(encodeCanonicalCbor(-0));
    expect([...ours]).toEqual([0x00]);
    expect(Buffer.from(encodeCanonicalCbor(0)).equals(ours)).toBe(true);

    const probe = Buffer.from(cbor.encodeCanonical({ a: 1 }));
    if (probe.length < 3) return; // Bun host cbor broken — skip Node compare
    const theirs = Buffer.from(cbor.encodeCanonical(-0));
    // Node's canonical encoder typically emits a float encoding for -0.
    expect(ours.equals(theirs), `Node -0 bytes=${Buffer.from(theirs).toString("hex")}`).toBe(false);
  });

  it("round-trips CBOR payload with stable key order", async () => {
    const payload = {
      id: "00000000-0000-7000-8000-000000000001",
      prevHash: WORM_GENESIS_PREV_HASH,
      chainIndex: 0,
      writtenAt: "2026-01-01T00:00:00.000Z",
      type: "SESSION_START" as const,
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "s1",
      metadata: { z: 1, a: 2 },
    };
    const a = await Effect.runPromise(serializeWormEntry(payload, "cbor"));
    const b = await Effect.runPromise(
      serializeWormEntry(
        {
          ...payload,
          metadata: { a: 2, z: 1 },
        },
        "cbor"
      )
    );
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    const back = await Effect.runPromise(deserializeWormEntry(a, "cbor"));
    expect(back.sessionId).toBe("s1");
    expect(back.metadata).toEqual({ a: 2, z: 1 });
  });

  it("CBOR and JSON dialects produce different hashes for the same content", async () => {
    const sealedCbor = await Effect.runPromise(
      sealHashChainRecord({
        prev: null,
        body: {
          id: "00000000-0000-7000-8000-000000000001",
          writtenAt: "2026-01-01T00:00:00.000Z",
          type: "SESSION_START",
          timestamp: "2026-01-01T00:00:00.000Z",
          sessionId: "s1",
        },
        serializationVersion: "cbor",
      })
    );
    const sealedJson = await Effect.runPromise(
      sealHashChainRecord({
        prev: null,
        body: {
          id: "00000000-0000-7000-8000-000000000001",
          writtenAt: "2026-01-01T00:00:00.000Z",
          type: "SESSION_START",
          timestamp: "2026-01-01T00:00:00.000Z",
          sessionId: "s1",
        },
        serializationVersion: "json",
      })
    );
    expect(sealedCbor.hash).not.toBe(sealedJson.hash);
    expect(
      await Effect.runPromise(recomputeEntryHash({ ...sealedCbor, backendAcks: [] }, "cbor"))
    ).toBe(sealedCbor.hash);
    expect(
      await Effect.runPromise(recomputeEntryHash({ ...sealedJson, backendAcks: [] }, "json"))
    ).toBe(sealedJson.hash);
  });

  it("formatAtIndex honors one-time switch", () => {
    const meta = {
      serializationVersion: "cbor" as const,
      versionChangedAtIndex: 2,
    };
    expect(formatAtIndex(meta, 0)).toBe("json");
    expect(formatAtIndex(meta, 1)).toBe("json");
    expect(formatAtIndex(meta, 2)).toBe("cbor");
    expect(formatAtIndex(DEFAULT_CBOR_CHAIN_METADATA, 99)).toBe("cbor");
    expect(formatAtIndex(LEGACY_JSON_CHAIN_METADATA, 0)).toBe("json");
  });

  it("resolveChainMetadata defaults to CBOR", () => {
    expect(resolveChainMetadata(undefined, null)).toEqual(DEFAULT_CBOR_CHAIN_METADATA);
    expect(resolveChainMetadata(LEGACY_JSON_CHAIN_METADATA, null)).toEqual(
      LEGACY_JSON_CHAIN_METADATA
    );
  });

  it("verifies a mixed JSON→CBOR chain via versionChangedAtIndex", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();

    const legacy = await WORMAuditTrail.create({
      writeDialectFixedOnBoot: false,
      local,
      remote,
      ...trailDefaults,
      chainMetadata: LEGACY_JSON_CHAIN_METADATA,
    });
    await legacy.append({
      type: "SESSION_START",
      timestamp: "2026-09-01T00:00:00.000Z",
      sessionId: "mix",
    });
    await legacy.append({
      type: "TOOL_CALL_ATTEMPT",
      timestamp: "2026-09-01T00:00:01.000Z",
      sessionId: "mix",
    });
    await legacy.stop();

    const migrated = await WORMAuditTrail.create({
      writeDialectFixedOnBoot: false,
      local,
      remote,
      ...trailDefaults,
      chainMetadata: {
        serializationVersion: "cbor",
        versionChangedAtIndex: 2,
      },
    });
    await migrated.append({
      type: "TOOL_CALL_RESULT",
      timestamp: "2026-09-01T00:00:02.000Z",
      sessionId: "mix",
    });
    const verification = await migrated.verify();
    expect(verification.valid).toBe(true);
    const rows = await migrated.query({ sessionId: "mix" });
    expect(rows).toHaveLength(3);
    expect(await Effect.runPromise(recomputeEntryHash(rows[0]!, "json"))).toBe(rows[0]!.hash);
    expect(await Effect.runPromise(recomputeEntryHash(rows[2]!, "cbor"))).toBe(rows[2]!.hash);
    await migrated.stop();
  });

  it("recomputeEntryHash tolerates legacy lone-surrogate metadata (verify must not throw)", async () => {
    // Pre-#1613 chains could store ill-formed Unicode; verify must re-hash them,
    // not crash on assertWormSealPlainJson (gate is append/seal only).
    const lone = "\uD800";
    const content = {
      id: "00000000-0000-7000-8000-000000000042",
      writtenAt: "2026-01-01T00:00:00.000Z",
      type: "MCP_TOOL_RESULT",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "legacy-surrogate",
      agentName: "test",
      prevHash: "0".repeat(64),
      chainIndex: 0,
      metadata: { detail: lone },
    };
    const bytes = await Effect.runPromise(serializeWormEntry(content, "cbor"));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const row = { ...content, hash, backendAcks: [] as string[] };
    await expect(Effect.runPromise(recomputeEntryHash(row, "cbor"))).resolves.toBe(hash);
  });

  it("CBOR hash matches after JSON persistence strips undefined fields", async () => {
    const sealed = await Effect.runPromise(
      sealHashChainRecord({
        prev: null,
        body: {
          id: "00000000-0000-7000-8000-000000000099",
          writtenAt: "2026-01-01T00:00:00.000Z",
          type: "PANGUARD_DENY",
          timestamp: "2026-01-01T00:00:00.000Z",
          sessionId: "s-undef",
          agentName: "cline",
          virtualKeyId: undefined,
          cellId: undefined,
          metadata: { toolName: "sandbox_exec", extra: undefined },
        },
        serializationVersion: "cbor",
      })
    );
    const persisted = JSON.parse(
      JSON.stringify({ ...sealed, backendAcks: [] })
    ) as typeof sealed & { backendAcks: string[] };
    expect(await Effect.runPromise(recomputeEntryHash(persisted, "cbor"))).toBe(sealed.hash);
  });
});
