/**
 * Home sync against a real HTTP object store: a deleted note must not come back,
 * and sync must stop when it cannot tell what was deleted.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appendErasureTombstone, loadErasureTombstonePaths } from "clawql-memory";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runSyncPull, runSyncPush } from "./engine.js";

const etagOf = (body: Buffer) => `"${createHash("md5").update(body).digest("hex")}"`;

/** The parts of S3 that sync uses, including conditional writes. */
async function startObjectStore(): Promise<{ server: Server; objects: Map<string, Buffer> }> {
  const objects = new Map<string, Buffer>();
  const server = createServer(async (req, res) => {
    const key = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const stored = objects.get(key);
    if (req.method === "PUT") {
      const wanted = req.headers["if-match"];
      const clash =
        (req.headers["if-none-match"] === "*" && stored) ||
        (wanted && (!stored || etagOf(stored) !== wanted));
      if (clash) return void res.writeHead(412).end();
      const body = Buffer.concat(chunks);
      objects.set(key, body);
      return void res.writeHead(200, { etag: etagOf(body) }).end();
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      return void res.writeHead(204).end();
    }
    if (!stored) return void res.writeHead(404).end();
    res.writeHead(200, { etag: etagOf(stored) });
    res.end(req.method === "HEAD" ? undefined : stored);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, objects };
}

describe("home sync and deletion records", () => {
  let home = "";
  let store: Awaited<ReturnType<typeof startObjectStore>>;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(async () => {
    savedEnv = { ...process.env };
    home = await mkdtemp(join(tmpdir(), "clawql-sync-erasure-"));
    store = await startObjectStore();
    Object.assign(process.env, {
      CLAWQL_HOME: home,
      CLAWQL_SYNC_PROVIDER: "s3",
      CLAWQL_SYNC_BUCKET: "team",
      CLAWQL_SYNC_ENDPOINT: `http://127.0.0.1:${(store.server.address() as AddressInfo).port}`,
      CLAWQL_AWS_ACCESS_KEY_ID: "test",
      CLAWQL_AWS_SECRET_ACCESS_KEY: "test",
      CLAWQL_MEMORY_DB: "0",
    });
  });
  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    store.server.closeAllConnections();
    await new Promise((resolve) => store.server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });

  const write = async (rel: string, text: string) => {
    await mkdir(dirname(join(home, rel)), { recursive: true });
    await writeFile(join(home, rel), text, "utf8");
  };
  const exists = (rel: string) =>
    access(join(home, rel)).then(
      () => true,
      () => false
    );

  it("does not bring a deleted note back", async () => {
    await write("Memory/gone.md", "secret");
    await write("Memory/kept.md", "fine");
    await runSyncPush();

    await rm(join(home, "Memory"), { recursive: true });
    await appendErasureTombstone(home, { path: "Memory/gone.md" });
    await runSyncPull();
    expect(await exists("Memory/kept.md")).toBe(true);
    expect(await exists("Memory/gone.md")).toBe(false);

    await runSyncPush();
    expect([...store.objects.keys()].filter((key) => key.endsWith(".md"))).toEqual([
      "/team/Memory/kept.md",
    ]);
  });

  it("honors each company's own records when company folders are synced", async () => {
    process.env.CLAWQL_SYNC_INCLUDE = "orgs";
    await write("orgs/org-a/Memory/gone.md", "secret");
    await write("orgs/org-b/Memory/gone.md", "another company's note");
    await runSyncPush();

    await rm(join(home, "orgs"), { recursive: true });
    await appendErasureTombstone(join(home, "orgs", "org-a"), { path: "Memory/gone.md" });
    await runSyncPull();
    expect(await exists("orgs/org-a/Memory/gone.md")).toBe(false);
    expect(await exists("orgs/org-b/Memory/gone.md")).toBe(true);
  });

  it("lets a new note at a deleted path sync again", async () => {
    await appendErasureTombstone(home, { path: "Memory/reused.md" });
    await write("Memory/reused.md", "new note");
    await runSyncPush();
    expect(await loadErasureTombstonePaths(home)).toEqual(new Set());

    await runSyncPull();
    expect(await readFile(join(home, "Memory/reused.md"), "utf8")).toBe("new note");
  });

  it("stops instead of guessing when the records cannot be read", async () => {
    await write("Memory/gone.md", "secret");
    await runSyncPush();
    await rm(join(home, "Memory"), { recursive: true });
    await write(".clawql/erasure-tombstones.json", "{damaged");

    await expect(runSyncPull()).rejects.toThrow(/could not read the deleted-path list/);
    expect(await exists("Memory/gone.md")).toBe(false);
    await expect(runSyncPush()).rejects.toThrow(/could not read the deleted-path list/);
  });
});
