/**
 * MEMORY_* seals must use pathId only — never readable vault paths or
 * plaintext edit fragments / recall queries (erasure model / ADR 0019).
 */
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { appendMemoryEventToWormEffect, wormInputFromMemoryEvent } from "./sinks.js";
import {
  bootProcessWormFromEnvEffect,
  processWormBootState,
  resetProcessWormForTests,
} from "./process-worm.js";

describe("wormInputFromMemoryEvent pathId scrub", () => {
  afterEach(async () => {
    await Effect.runPromise(resetProcessWormForTests());
    process.env.CLAWQL_WORM_ENABLED = "0";
    delete process.env.CLAWQL_WORM_LOCAL;
    delete process.env.CLAWQL_WORM_REMOTE;
    delete process.env.CLAWQL_WORM_SESSION_ID;
    delete process.env.CLAWQL_WORM_RECONCILE_MS;
  });

  it("prefers pathId and omits readable path when both are present", async () => {
    const input = await Effect.runPromise(
      wormInputFromMemoryEvent({
        kind: "MEMORY_EDITED",
        at: "2026-12-06T00:00:00.000Z",
        path: "Memory/eng/secret-note.md",
        pathId: "a".repeat(32),
        detail: {
          oldText: { length: 3, hash: "hmac-sha256:" + "b".repeat(64) },
          newText: { length: 3, hash: "hmac-sha256:" + "c".repeat(64) },
        },
      })
    );
    const meta = input.metadata as Record<string, unknown>;
    expect(meta.pathId).toBe("a".repeat(32));
    expect(meta.path).toBeUndefined();
    const sealed = JSON.stringify(input);
    expect(sealed).not.toContain("Memory/eng/secret-note.md");
    expect(sealed).not.toContain("secret-note");
  });

  it("refuses path without pathId", async () => {
    const exit = await Effect.runPromiseExit(
      wormInputFromMemoryEvent({
        kind: "MEMORY_INGESTED",
        at: "2026-12-06T00:00:00.000Z",
        path: "Memory/eng/secret-note.md",
      })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("refuses plaintext detail.query", async () => {
    const exit = await Effect.runPromiseExit(
      wormInputFromMemoryEvent({
        kind: "MEMORY_RECALL",
        at: "2026-12-06T00:00:00.000Z",
        detail: { query: "find Alpha River Brief", hitCount: 1 },
      })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("seals MEMORY_EDITED digests without plaintext fragments into process WORM", async () => {
    process.env.CLAWQL_WORM_ENABLED = "1";
    process.env.CLAWQL_WORM_LOCAL = "memory";
    process.env.CLAWQL_WORM_REMOTE = "memory";
    process.env.CLAWQL_WORM_RECONCILE_MS = "0";

    const svc = await Effect.runPromise(bootProcessWormFromEnvEffect());
    expect(svc).not.toBeNull();
    expect(await Effect.runPromise(processWormBootState())).toBe("ready");

    const oldPlain = "UNIQUE-OLD-FRAGMENT-XYZ";
    const newPlain = "UNIQUE-NEW-FRAGMENT-XYZ";
    const vaultPath = "Memory/eng/handbook-alpha.md";

    const entry = await Effect.runPromise(
      appendMemoryEventToWormEffect({
        kind: "MEMORY_EDITED",
        at: new Date().toISOString(),
        pathId: "d".repeat(32),
        // Deliberately also pass path — mapper must drop it when pathId is set.
        path: vaultPath,
        detail: {
          format: "string_replace",
          oldText: { length: oldPlain.length, hash: "hmac-sha256:" + "e".repeat(64) },
          newText: { length: newPlain.length, hash: "hmac-sha256:" + "f".repeat(64) },
        },
      })
    );
    expect(entry).not.toBeNull();
    expect(entry!.type).toBe("MEMORY_EDITED");
    const sealed = JSON.stringify(entry);
    expect(sealed).not.toContain(vaultPath);
    expect(sealed).not.toContain("handbook-alpha");
    expect(sealed).not.toContain(oldPlain);
    expect(sealed).not.toContain(newPlain);
    expect(sealed).toContain("d".repeat(32));
    expect((entry!.metadata as { pathId?: string }).pathId).toBe("d".repeat(32));
    expect((entry!.metadata as { path?: string }).path).toBeUndefined();
  });
});
