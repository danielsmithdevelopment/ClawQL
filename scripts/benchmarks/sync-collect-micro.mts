#!/usr/bin/env npx tsx
/**
 * Microbench: collectLocalSyncFiles cold (no cache) vs warm local hash cache.
 */
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectLocalSyncFiles } from "../../src/home-sync/collect.ts";

async function main(): Promise<void> {
  const home = join(tmpdir(), `clawql-sync-micro-${process.pid}`);
  await rm(home, { recursive: true, force: true });
  await mkdir(join(home, "Memory"), { recursive: true });
  const n = Number(process.env.N ?? 400);
  for (let i = 0; i < n; i++) {
    const body = `# Note ${i}\n\ncontent-${i}-${"x".repeat(200)}\n`;
    await writeFile(join(home, `Memory/note-${i}.md`), body);
  }

  delete process.env.CLAWQL_SYNC_ALWAYS_HASH;

  // Cold: empty cache (first collect writes cache)
  await rm(join(home, ".clawql"), { recursive: true, force: true }).catch(() => undefined);
  const tCold0 = performance.now();
  await collectLocalSyncFiles(home, ["Memory"]);
  const coldMs = performance.now() - tCold0;

  // Warm: local inode/size/mtimeNs/ctimeMs cache hits
  const rounds = 5;
  const tWarm0 = performance.now();
  for (let r = 0; r < rounds; r++) {
    await collectLocalSyncFiles(home, ["Memory"]);
  }
  const warmMs = (performance.now() - tWarm0) / rounds;

  process.env.CLAWQL_SYNC_ALWAYS_HASH = "1";
  const tForce0 = performance.now();
  for (let r = 0; r < rounds; r++) {
    await collectLocalSyncFiles(home, ["Memory"]);
  }
  const forceMs = (performance.now() - tForce0) / rounds;
  delete process.env.CLAWQL_SYNC_ALWAYS_HASH;

  console.log(
    JSON.stringify({
      n,
      coldFirstMs: Number(coldMs.toFixed(3)),
      warmLocalCacheMs: Number(warmMs.toFixed(3)),
      alwaysHashMs: Number(forceMs.toFixed(3)),
      speedupWarmVsCold: Number((coldMs / warmMs).toFixed(1)),
    })
  );

  await rm(home, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
