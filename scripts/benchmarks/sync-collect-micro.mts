#!/usr/bin/env npx tsx
/**
 * Microbench: collectLocalSyncFiles with vs without prior size+mtime sha reuse.
 */
import { mkdir, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { collectLocalSyncFiles, type SyncFileEntry } from "../../src/home-sync/collect.ts";

async function main(): Promise<void> {
  const home = join(tmpdir(), `clawql-sync-micro-${process.pid}`);
  await rm(home, { recursive: true, force: true });
  await mkdir(join(home, "Memory"), { recursive: true });
  const n = Number(process.env.N ?? 400);
  const prior: Record<string, SyncFileEntry> = {};
  for (let i = 0; i < n; i++) {
    const body = `# Note ${i}\n\ncontent-${i}-${"x".repeat(200)}\n`;
    const path = `Memory/note-${i}.md`;
    const abs = join(home, path);
    await writeFile(abs, body);
    const st = await stat(abs);
    prior[path] = {
      sha256: createHash("sha256").update(body).digest("hex"),
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  }

  const warm = async (label: string, opts?: { priorEntries?: typeof prior }) => {
    // discard cold
    await collectLocalSyncFiles(home, ["Memory"], opts);
    const t0 = performance.now();
    const rounds = 5;
    for (let r = 0; r < rounds; r++) {
      await collectLocalSyncFiles(home, ["Memory"], opts);
    }
    const ms = (performance.now() - t0) / rounds;
    console.log(JSON.stringify({ label, n, msPerCollect: Number(ms.toFixed(3)) }));
  };

  delete process.env.CLAWQL_SYNC_ALWAYS_HASH;
  await warm("no-prior-full-hash");
  await warm("with-prior-reuse", { priorEntries: prior });
  process.env.CLAWQL_SYNC_ALWAYS_HASH = "1";
  await warm("always-hash-with-prior", { priorEntries: prior });
  delete process.env.CLAWQL_SYNC_ALWAYS_HASH;

  await rm(home, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
