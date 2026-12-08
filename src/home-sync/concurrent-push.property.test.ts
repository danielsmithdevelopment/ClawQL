/**
 * P9 — concurrent pushers / conflict-safe merge (seeds 8ece734d4 / #1605).
 *
 * - Disjoint path pushers: conditional put + re-fetch merge keeps every key.
 * - Conflict paths: local does not overlay remote when plan said conflict.
 * - Same-path race: conditional byte uploads + manifest; hash always matches bytes.
 * - Concurrent plain removal: missing nowSha after plan had one is a race conflict.
 * - Leftover object (no manifest): identical bytes adopt; --force overwrites via If-Match.
 */
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  applyUploads,
  buildPushLocalCommitted,
  mergeManifestFiles,
  selectLocalOverlayForManifestWrite,
  withUploadedEtags,
  writeRemoteManifestEffect,
} from "./engine.js";
import { createMemoryObjectStorageClient } from "./memory-object-store.js";
import { objectKeyForRelPath } from "./paths.js";
import type {
  ResolvedHomeSyncConfig,
  SyncFileEntry,
  SyncManifest,
  SyncPlanEntry,
} from "./types.js";

function sha256Hex(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

function entryFromBody(body: string, mtimeMs = 1, etag?: string): SyncFileEntry {
  const buf = Buffer.from(body, "utf8");
  return { sha256: sha256Hex(buf), size: buf.length, mtimeMs, ...(etag ? { etag } : {}) };
}

const hexShaArb = fc
  .uint8Array({ minLength: 32, maxLength: 32 })
  .map((b) => Buffer.from(b).toString("hex"));

const fileEntryArb: fc.Arbitrary<SyncFileEntry> = fc.record({
  sha256: hexShaArb,
  size: fc.integer({ min: 0, max: 10_000 }),
  mtimeMs: fc.integer({ min: 0, max: 1e12 }),
});

function stubConfig(
  manifestKey: string,
  provider: "r2" | "s3" | "gcs" = "r2"
): ResolvedHomeSyncConfig {
  return {
    version: 1,
    home: "/tmp/clawql-p9-unused",
    provider,
    bucket: "test",
    prefix: "",
    manifestKey,
    include: ["Memory"],
  };
}

describe("P9 concurrent pushers (8ece734d4 / #1605)", () => {
  it("conflict paths keep remote hash (no local overlay of unuploaded edits)", () => {
    fc.assert(
      fc.property(fileEntryArb, fileEntryArb, fileEntryArb, (remoteE, localE, otherRemote) => {
        fc.pre(remoteE.sha256 !== localE.sha256);
        const path = "Memory/conflict.md";
        const local = new Map<string, SyncFileEntry>([[path, localE]]);
        const actions: SyncPlanEntry[] = [
          { path, action: "conflict", reason: "remote differs (use --force)" },
        ];
        const { localCommitted, uploadedPaths } = buildPushLocalCommitted(local, actions);
        expect(localCommitted.size).toBe(0);
        const remote: SyncManifest = {
          version: 1,
          updatedAt: "t0",
          files: { [path]: remoteE, "Memory/other.md": otherRemote },
        };
        const { overlay } = selectLocalOverlayForManifestWrite(
          localCommitted,
          uploadedPaths,
          remote,
          remote
        );
        const merged = mergeManifestFiles(overlay, remote, new Set());
        expect(merged[path]?.sha256).toBe(remoteE.sha256);
        expect(merged["Memory/other.md"]?.sha256).toBe(otherRemote.sha256);
      }),
      { numRuns: 80 }
    );
  });

  it("uploaded path removed since plan is a race conflict (no resurrection)", () => {
    const path = "Memory/gone.md";
    const local = new Map([[path, entryFromBody("still-here")]]);
    const baseline: SyncManifest = {
      version: 1,
      updatedAt: "t0",
      files: { [path]: entryFromBody("old") },
    };
    const fetched: SyncManifest = { version: 1, updatedAt: "t1", files: {} };
    const { overlay, raceConflicts } = selectLocalOverlayForManifestWrite(
      local,
      new Set([path]),
      baseline,
      fetched
    );
    expect(raceConflicts).toContain(path);
    expect(overlay.has(path)).toBe(false);
    const merged = mergeManifestFiles(overlay, fetched, new Set());
    expect(merged[path]).toBeUndefined();
  });

  it("named seed: two concurrent pushers retain both new paths; hashes match bytes", async () => {
    const manifestKey = "clawql-home/manifest.json";
    const store = createMemoryObjectStorageClient();
    const config = stubConfig(manifestKey);
    const m0: SyncManifest = {
      version: 1,
      updatedAt: "t0",
      files: { "Memory/shared.md": entryFromBody("shared") },
    };
    await store.putJson(manifestKey, m0);

    const pathA = "Memory/from-a.md";
    const pathB = "Memory/from-b.md";
    const bodyA = "from-a";
    const bodyB = "from-b";
    const putA = await store.putBytes(
      objectKeyForRelPath("", pathA),
      Buffer.from(bodyA),
      undefined,
      {
        ifNoneMatchStar: true,
      }
    );
    const putB = await store.putBytes(
      objectKeyForRelPath("", pathB),
      Buffer.from(bodyB),
      undefined,
      {
        ifNoneMatchStar: true,
      }
    );
    const localA = new Map([[pathA, entryFromBody(bodyA, 1, putA.etag)]]);
    const localB = new Map([[pathB, entryFromBody(bodyB, 2, putB.etag)]]);

    await Promise.all([
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          { localCommitted: localA, uploadedPaths: new Set([pathA]), baselineRemote: m0 },
          false
        )
      ),
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          { localCommitted: localB, uploadedPaths: new Set([pathB]), baselineRemote: m0 },
          false
        )
      ),
    ]);

    const final = store.peekJson<SyncManifest>(manifestKey)!;
    expect(final.files[pathA]?.sha256).toBe(localA.get(pathA)!.sha256);
    expect(final.files[pathB]?.sha256).toBe(localB.get(pathB)!.sha256);
    for (const path of [pathA, pathB]) {
      const bytes = await store.getBytes(objectKeyForRelPath("", path));
      expect(sha256Hex(bytes!)).toBe(final.files[path]!.sha256);
    }
  });

  it("property: N concurrent disjoint writers; hashes match bytes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.dictionary(
          fc.integer({ min: 0, max: 6 }).map((i) => `Memory/r${i}.md`),
          fileEntryArb,
          { minKeys: 1, maxKeys: 5 }
        ),
        async (homeCount, remoteFiles) => {
          const manifestKey = `manifest-${homeCount}-${Object.keys(remoteFiles).length}.json`;
          const store = createMemoryObjectStorageClient();
          const config = stubConfig(manifestKey);
          const m0: SyncManifest = { version: 1, updatedAt: "t0", files: { ...remoteFiles } };
          await store.putJson(manifestKey, m0);

          const locals: { map: Map<string, SyncFileEntry>; path: string; body: string }[] = [];
          const expected = new Set(Object.keys(remoteFiles));
          for (let h = 0; h < homeCount; h++) {
            const path = `Memory/home${h}.md`;
            const body = `home-${h}-body-${Object.keys(remoteFiles).length}`;
            const put = await store.putBytes(
              objectKeyForRelPath("", path),
              Buffer.from(body),
              undefined,
              { ifNoneMatchStar: true }
            );
            locals.push({
              map: new Map([[path, entryFromBody(body, h + 1, put.etag)]]),
              path,
              body,
            });
            expected.add(path);
          }

          await Promise.all(
            locals.map(({ map, path }) =>
              Effect.runPromise(
                writeRemoteManifestEffect(
                  store,
                  config,
                  { localCommitted: map, uploadedPaths: new Set([path]), baselineRemote: m0 },
                  false
                )
              )
            )
          );

          const final = store.peekJson<SyncManifest>(manifestKey)!;
          for (const k of expected) expect(final.files[k]).toBeDefined();
          for (const { path, body } of locals) {
            const bytes = await store.getBytes(objectKeyForRelPath("", path));
            expect(sha256Hex(bytes!)).toBe(final.files[path]!.sha256);
            expect(sha256Hex(Buffer.from(body))).toBe(final.files[path]!.sha256);
          }
        }
      ),
      { numRuns: 20 }
    );
  });

  it("same-path race: conditional bytes keep manifest hash === bucket bytes (fc.scheduler)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (s) => {
        const manifestKey = "same-path.json";
        const store = createMemoryObjectStorageClient();
        const config = stubConfig(manifestKey);
        const m0: SyncManifest = { version: 1, updatedAt: "t0", files: {} };
        await store.putJson(manifestKey, m0);

        const path = "Memory/same.md";
        const key = objectKeyForRelPath("", path);
        const bodyA = "content-A";
        const bodyB = "content-B";

        // fc.scheduler().schedule takes a Promise (not an async thunk).
        const uploadA = s.schedule(
          (async () => {
            try {
              const put = await store.putBytes(key, Buffer.from(bodyA), undefined, {
                ifNoneMatchStar: true,
              });
              return { ok: true as const, entry: entryFromBody(bodyA, 1, put.etag) };
            } catch {
              return { ok: false as const };
            }
          })()
        );
        const uploadB = s.schedule(
          (async () => {
            try {
              const put = await store.putBytes(key, Buffer.from(bodyB), undefined, {
                ifNoneMatchStar: true,
              });
              return { ok: true as const, entry: entryFromBody(bodyB, 2, put.etag) };
            } catch {
              return { ok: false as const };
            }
          })()
        );
        await s.waitAll();
        const [resA, resB] = await Promise.all([uploadA, uploadB]);
        const winners = [resA, resB].filter((r) => r.ok);
        expect(winners).toHaveLength(1);
        const winner = winners[0]!;
        if (!winner.ok) throw new Error("unreachable");

        const writeA = s.schedule(
          Effect.runPromise(
            writeRemoteManifestEffect(
              store,
              config,
              {
                localCommitted: resA.ok ? new Map([[path, resA.entry]]) : new Map(),
                uploadedPaths: resA.ok ? new Set([path]) : new Set(),
                baselineRemote: m0,
              },
              false
            )
          )
        );
        const writeB = s.schedule(
          Effect.runPromise(
            writeRemoteManifestEffect(
              store,
              config,
              {
                localCommitted: resB.ok ? new Map([[path, resB.entry]]) : new Map(),
                uploadedPaths: resB.ok ? new Set([path]) : new Set(),
                baselineRemote: m0,
              },
              false
            )
          )
        );
        await s.waitAll();
        await Promise.all([writeA, writeB]);
        const final = store.peekJson<SyncManifest>(manifestKey)!;
        const bytes = await store.getBytes(key);
        expect(bytes).toBeTruthy();
        expect(final.files[path]?.sha256).toBe(sha256Hex(bytes!));
        expect(final.files[path]?.sha256).toBe(winner.entry.sha256);
      }),
      { numRuns: 40 }
    );
  });

  it("applyUploads: second If-None-Match * on same path is a byte conflict", async () => {
    const store = createMemoryObjectStorageClient();
    const config = stubConfig("u.json");
    const path = "Memory/x.md";
    const home = await mkdtemp(join(tmpdir(), "clawql-p9-"));
    await mkdir(join(home, "Memory"), { recursive: true });
    await writeFile(join(home, path), "body-a");
    const actions: SyncPlanEntry[] = [{ path, action: "upload", reason: "new locally" }];
    const first = await applyUploads(store, config, home, actions, false, null, true, false);
    expect(first.uploaded).toBe(1);
    expect(first.byteConflicts).toEqual([]);
    await writeFile(join(home, path), "body-b");
    const second = await applyUploads(store, config, home, actions, false, null, true, false);
    expect(second.uploaded).toBe(0);
    expect(second.byteConflicts).toEqual([path]);
    const bytes = await store.getBytes(objectKeyForRelPath("", path));
    expect(sha256Hex(bytes!)).toBe(sha256Hex("body-a"));
  });

  it("leftover object with no manifest entry: identical bytes adopt ETag; different conflict or --force overwrite", async () => {
    const path = "Memory/leftover.md";
    const key = objectKeyForRelPath("", path);
    const actions: SyncPlanEntry[] = [{ path, action: "upload", reason: "new locally" }];

    // Same content as leftover → adopt (no stuck conflict).
    {
      const store = createMemoryObjectStorageClient();
      const config = stubConfig("leftover-same.json");
      const put = await store.putBytes(key, Buffer.from("same-body"), undefined);
      expect(put.etag).toBeTruthy();
      const home = await mkdtemp(join(tmpdir(), "clawql-p9-same-"));
      await mkdir(join(home, "Memory"), { recursive: true });
      await writeFile(join(home, path), "same-body");
      let bodyGets = 0;
      let etagGets = 0;
      const counting = {
        ...store,
        getBytesWithEtag: async (k: string) => {
          bodyGets += 1;
          return store.getBytesWithEtag(k);
        },
        getEtag: async (k: string) => {
          etagGets += 1;
          return store.getEtag(k);
        },
        getBytes: async (k: string) => {
          bodyGets += 1;
          return store.getBytes(k);
        },
      };
      const result = await applyUploads(counting, config, home, actions, false, null, true, false);
      expect(result.uploaded).toBe(1);
      expect(result.byteConflicts).toEqual([]);
      expect(result.etagsByPath.get(path)).toBe(put.etag);
      expect(bodyGets).toBe(1);
      expect(etagGets).toBe(0);
      const bytes = await store.getBytes(key);
      expect(sha256Hex(bytes!)).toBe(sha256Hex("same-body"));
    }

    // Different content without --force → conflict; bytes unchanged.
    {
      const store = createMemoryObjectStorageClient();
      const config = stubConfig("leftover-diff.json");
      await store.putBytes(key, Buffer.from("remote-body"), undefined);
      const home = await mkdtemp(join(tmpdir(), "clawql-p9-diff-"));
      await mkdir(join(home, "Memory"), { recursive: true });
      await writeFile(join(home, path), "local-body");
      const conflicted = await applyUploads(store, config, home, actions, false, null, true, false);
      expect(conflicted.uploaded).toBe(0);
      expect(conflicted.byteConflicts).toEqual([path]);
      expect(sha256Hex((await store.getBytes(key))!)).toBe(sha256Hex("remote-body"));

      // --force looks up live ETag and overwrites with If-Match.
      const forced = await applyUploads(store, config, home, actions, false, null, true, true);
      expect(forced.uploaded).toBe(1);
      expect(forced.byteConflicts).toEqual([]);
      expect(forced.etagsByPath.has(path)).toBe(true);
      expect(sha256Hex((await store.getBytes(key))!)).toBe(sha256Hex("local-body"));
    }
  });

  it("gcs refuses conditional writes unless CLAWQL_SYNC_SINGLE_WRITER=1", async () => {
    const store = createMemoryObjectStorageClient();
    const config = stubConfig("gcs.json", "gcs");
    const prev = process.env.CLAWQL_SYNC_SINGLE_WRITER;
    delete process.env.CLAWQL_SYNC_SINGLE_WRITER;
    try {
      await expect(
        Effect.runPromise(
          writeRemoteManifestEffect(
            store,
            config,
            {
              localCommitted: new Map([["Memory/a.md", entryFromBody("a")]]),
              uploadedPaths: new Set(["Memory/a.md"]),
              baselineRemote: null,
            },
            false
          )
        )
      ).rejects.toThrow(/Google Cloud Storage.*CLAWQL_SYNC_SINGLE_WRITER/);
    } finally {
      if (prev === undefined) delete process.env.CLAWQL_SYNC_SINGLE_WRITER;
      else process.env.CLAWQL_SYNC_SINGLE_WRITER = prev;
    }

    process.env.CLAWQL_SYNC_SINGLE_WRITER = "1";
    try {
      const out = await Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          {
            localCommitted: new Map([["Memory/a.md", entryFromBody("a")]]),
            uploadedPaths: new Set(["Memory/a.md"]),
            baselineRemote: null,
          },
          false
        )
      );
      expect(out.raceConflicts).toEqual([]);
      expect(store.peekJson<SyncManifest>("gcs.json")?.files["Memory/a.md"]).toBeDefined();
    } finally {
      delete process.env.CLAWQL_SYNC_SINGLE_WRITER;
    }
  });

  it("withUploadedEtags stamps etag onto local entries", () => {
    const local = new Map([["Memory/a.md", entryFromBody("a")]]);
    const stamped = withUploadedEtags(local, new Map([["Memory/a.md", `"e1"`]]));
    expect(stamped.get("Memory/a.md")?.etag).toBe(`"e1"`);
  });
});
