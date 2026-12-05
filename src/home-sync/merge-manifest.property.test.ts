/**
 * P9 — sync merge, no loss (seed 8ece734d4 / #1406).
 *
 * Sparse local push must never drop remote-only manifest paths
 * (production bug: ~401 → 12). Tombstones remove; local reuse clears tombstone.
 */
import { describe, expect, it } from "vitest";
import { mergeErasureTombstones, mergeManifestFiles } from "./engine.js";
import type { SyncFileEntry, SyncManifest } from "./types.js";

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

describe("P9 mergeManifestFiles property (8ece734d4)", () => {
  it("∀ random local ⊆ remote: remote-only keys survive unless tombstoned", () => {
    const rnd = mulberry32(0x1604_0002);
    for (let trial = 0; trial < 200; trial++) {
      const remoteKeys = Array.from(
        { length: 5 + Math.floor(rnd() * 40) },
        (_, i) => `Memory/r${i}.md`
      );
      const localCount = Math.floor(rnd() * (remoteKeys.length + 1));
      const localKeys = remoteKeys.slice(0, localCount);
      // Extra local-only paths
      const localOnly = Array.from({ length: Math.floor(rnd() * 5) }, (_, i) => `Memory/l${i}.md`);

      const remoteFiles: Record<string, SyncFileEntry> = {};
      for (const k of remoteKeys) remoteFiles[k] = entry(rnd);

      const local = new Map<string, SyncFileEntry>();
      for (const k of localKeys) local.set(k, entry(rnd));
      for (const k of localOnly) local.set(k, entry(rnd));

      const tombCount = Math.floor(rnd() * 3);
      const tombs = new Set<string>();
      for (let i = 0; i < tombCount && remoteKeys.length > 0; i++) {
        tombs.add(remoteKeys[Math.floor(rnd() * remoteKeys.length)]!);
      }

      const remote: SyncManifest = { version: 1, updatedAt: "t", files: remoteFiles };
      const merged = mergeManifestFiles(local, remote, tombs);

      for (const k of remoteKeys) {
        if (tombs.has(k)) {
          expect(merged[k], `tombstoned ${k} must be absent`).toBeUndefined();
        } else if (!local.has(k)) {
          expect(merged[k]?.sha256, `remote-only ${k} retained`).toBe(remoteFiles[k]!.sha256);
        } else {
          expect(merged[k]?.sha256, `local wins on ${k}`).toBe(local.get(k)!.sha256);
        }
      }
      for (const k of localOnly) {
        if (!tombs.has(k)) expect(merged[k]?.sha256).toBe(local.get(k)!.sha256);
      }
    }
  });

  it("reuse path: local file clears tombstone membership for merge", () => {
    const remote: SyncManifest = {
      version: 1,
      updatedAt: "t",
      files: {},
      erasureTombstones: ["Memory/reused.md"],
    };
    const localTombs = new Set(["Memory/reused.md"]);
    const tombs = mergeErasureTombstones(localTombs, remote);
    // Simulate engine reuse clear
    tombs.delete("Memory/reused.md");
    const local = new Map<string, SyncFileEntry>([
      ["Memory/reused.md", { sha256: "a".repeat(64), size: 1, mtimeMs: 1 }],
    ]);
    const merged = mergeManifestFiles(local, remote, tombs);
    expect(merged["Memory/reused.md"]?.sha256).toBe("a".repeat(64));
  });
});
