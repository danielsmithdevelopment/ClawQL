/**
 * C3/C4 at WORM append: non-plain metadata and ill-formed strings fail closed.
 */
import { describe, expect, it } from "vitest";
import { MemoryBackend, WORMAuditTrail } from "./index.js";

const trailDefaults = {
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
  writeDialectFixedOnBoot: false,
} as const;

describe("WORM append C3/C4 rejection", () => {
  it("rejects Date in metadata with a clear field path", async () => {
    const trail = await WORMAuditTrail.create({
      ...trailDefaults,
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
    });
    await expect(
      trail.append({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "s-c3",
        metadata: { when: new Date() },
      })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/non-plain object.*append\.metadata\.when/),
    });
  });

  it("rejects lone surrogate strings in metadata", async () => {
    const trail = await WORMAuditTrail.create({
      ...trailDefaults,
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
    });
    await expect(
      trail.append({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "s-c4",
        metadata: { note: "\uD800" },
      })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/ill-formed Unicode.*append\.metadata\.note/),
    });
  });

  it("rejects Infinity in metadata", async () => {
    const trail = await WORMAuditTrail.create({
      ...trailDefaults,
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
    });
    await expect(
      trail.append({
        type: "SESSION_START",
        timestamp: new Date().toISOString(),
        sessionId: "s-inf",
        metadata: { score: Number.POSITIVE_INFINITY },
      })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/non-finite number.*append\.metadata\.score/),
    });
  });
});
