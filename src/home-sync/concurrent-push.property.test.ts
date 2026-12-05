/**
 * P9 — concurrent pushers / multi-home merge (seeds 8ece734d4 / #1605).
 *
 * Two homes that both start from the same remote must not drop each other's
 * new paths when writing the shared manifest. Production uses conditional
 * put + re-fetch merge; this suite locks the pure fold and the race.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { mergeManifestFiles, writeRemoteManifestEffect } from "./engine.js";
import { createMemoryObjectStorageClient } from "./memory-object-store.js";
import type { SyncFileEntry, SyncManifest } from "./types.js";
import type { ResolvedHomeSyncConfig } from "./types.js";

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function hex64(rnd: () => number): string {
  let s = "";
  for (let i = 0; i < 64; i++) s += Math.floor(rnd() * 16).toString(16);
  return s;
}

function entry(rnd: () => number): SyncFileEntry {
  return {
    sha256: hex64(rnd),
    size: Math.floor(rnd() * 10_000),
    mtimeMs: Math.floor(rnd() * 1e12),
  };
}

function stubConfig(manifestKey: string): ResolvedHomeSyncConfig {
  return {
    version: 1,
    home: "/tmp/clawql-p9-unused",
    provider: "r2",
    bucket: "test",
    prefix: "",
    manifestKey,
    include: ["Memory"],
  };
}

describe("P9 concurrent pushers (8ece734d4 / #1605)", () => {
  it("multi-home fold: sequential mergeManifestFiles retains every local's keys", () => {
    const rnd = mulberry32(0x1605_0009);
    for (let trial = 0; trial < 80; trial++) {
      const remoteKeys = Array.from(
        { length: 3 + Math.floor(rnd() * 12) },
        (_, i) => `Memory/r${i}.md`
      );
      const remoteFiles: Record<string, SyncFileEntry> = {};
      for (const k of remoteKeys) remoteFiles[k] = entry(rnd);
      let remote: SyncManifest = { version: 1, updatedAt: "t0", files: remoteFiles };

      const homeCount = 2 + Math.floor(rnd() * 3);
      const allLocalKeys = new Set<string>();
      for (let h = 0; h < homeCount; h++) {
        const local = new Map<string, SyncFileEntry>();
        const n = 1 + Math.floor(rnd() * 4);
        for (let i = 0; i < n; i++) {
          const k = `Memory/h${h}-n${i}.md`;
          local.set(k, entry(rnd));
          allLocalKeys.add(k);
        }
        // Occasionally overlap a remote key (local wins).
        if (rnd() < 0.4 && remoteKeys.length) {
          const k = remoteKeys[Math.floor(rnd() * remoteKeys.length)]!;
          local.set(k, entry(rnd));
          allLocalKeys.add(k);
        }
        const merged = mergeManifestFiles(local, remote, new Set());
        remote = { version: 1, updatedAt: `t${h}`, files: merged };
      }

      for (const k of remoteKeys) {
        expect(remote.files[k], `remote-only ${k} survived`).toBeDefined();
      }
      for (const k of allLocalKeys) {
        expect(remote.files[k], `local ${k} survived`).toBeDefined();
      }
    }
  });

  it("named seed: two concurrent pushers retain both new paths (no last-write-wins loss)", async () => {
    const manifestKey = "clawql-home/manifest.json";
    const store = createMemoryObjectStorageClient();
    const config = stubConfig(manifestKey);

    const m0: SyncManifest = {
      version: 1,
      updatedAt: "t0",
      files: {
        "Memory/shared.md": { sha256: "a".repeat(64), size: 1, mtimeMs: 1 },
      },
    };
    await store.putJson(manifestKey, m0);

    const localA = new Map<string, SyncFileEntry>([
      ["Memory/from-a.md", { sha256: "b".repeat(64), size: 2, mtimeMs: 2 }],
    ]);
    const localB = new Map<string, SyncFileEntry>([
      ["Memory/from-b.md", { sha256: "c".repeat(64), size: 3, mtimeMs: 3 }],
    ]);

    await Promise.all([
      Effect.runPromise(writeRemoteManifestEffect(store, config, localA, m0, false)),
      Effect.runPromise(writeRemoteManifestEffect(store, config, localB, m0, false)),
    ]);

    const final = store.peekJson<SyncManifest>(manifestKey);
    expect(final?.files["Memory/shared.md"]).toBeDefined();
    expect(final?.files["Memory/from-a.md"]?.sha256).toBe("b".repeat(64));
    expect(final?.files["Memory/from-b.md"]?.sha256).toBe("c".repeat(64));
  });

  it("property: N concurrent conditional writers lose no home's keys", async () => {
    const rnd = mulberry32(0x8ece_734d);
    for (let trial = 0; trial < 25; trial++) {
      const manifestKey = `manifest-${trial}.json`;
      const store = createMemoryObjectStorageClient();
      const config = stubConfig(manifestKey);

      const remoteKeys = Array.from(
        { length: 2 + Math.floor(rnd() * 6) },
        (_, i) => `Memory/r${i}.md`
      );
      const remoteFiles: Record<string, SyncFileEntry> = {};
      for (const k of remoteKeys) remoteFiles[k] = entry(rnd);
      const m0: SyncManifest = { version: 1, updatedAt: "t0", files: remoteFiles };
      await store.putJson(manifestKey, m0);

      const homeCount = 2 + Math.floor(rnd() * 3);
      const locals: Map<string, SyncFileEntry>[] = [];
      const expected = new Set(remoteKeys);
      for (let h = 0; h < homeCount; h++) {
        const local = new Map<string, SyncFileEntry>();
        const k = `Memory/home${h}.md`;
        local.set(k, entry(rnd));
        expected.add(k);
        locals.push(local);
      }

      await Promise.all(
        locals.map((local) =>
          Effect.runPromise(writeRemoteManifestEffect(store, config, local, m0, false))
        )
      );

      const final = store.peekJson<SyncManifest>(manifestKey);
      expect(final).toBeTruthy();
      for (const k of expected) {
        expect(final!.files[k], `trial ${trial} missing ${k}`).toBeDefined();
      }
    }
  });
});
