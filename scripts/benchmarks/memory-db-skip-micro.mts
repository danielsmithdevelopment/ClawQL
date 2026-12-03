#!/usr/bin/env npx tsx
/**
 * Microbench: syncMemoryDbFromDocuments — cold (all dirty) vs warm (all unchanged).
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function main(): Promise<void> {
  process.env.CLAWQL_MEMORY_DB = "1";
  process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1"; // skip embedding cost for this micro
  delete process.env.CLAWQL_EMBEDDING_PROVIDER;

  const { syncMemoryDbFromDocuments } = await import("../../packages/clawql-memory/src/db/memory-db.ts");

  const vault = join(tmpdir(), `clawql-mdb-micro-${process.pid}`);
  await rm(vault, { recursive: true, force: true });
  await mkdir(join(vault, "Memory"), { recursive: true });
  const n = Number(process.env.N ?? 80);
  const docs: { path: string; text: string; mtimeMs: number }[] = [];
  for (let i = 0; i < n; i++) {
    const text = `---\ntype: context\ntitle: Note ${i}\n---\n\n# Note ${i}\n\nBody ${i} [[Note ${(i + 1) % n}]].\n`;
    const path = `Memory/note-${i}.md`;
    await writeFile(join(vault, path), text);
    docs.push({ path, text, mtimeMs: Date.now() });
  }

  const tCold0 = performance.now();
  await syncMemoryDbFromDocuments(vault, docs);
  const coldMs = performance.now() - tCold0;

  const tWarm0 = performance.now();
  const rounds = 5;
  for (let r = 0; r < rounds; r++) {
    await syncMemoryDbFromDocuments(vault, docs);
  }
  const warmMs = (performance.now() - tWarm0) / rounds;

  console.log(
    JSON.stringify({
      n,
      coldFirstSyncMs: Number(coldMs.toFixed(2)),
      warmUnchangedMs: Number(warmMs.toFixed(2)),
      speedup: Number((coldMs / warmMs).toFixed(1)),
    })
  );

  await rm(vault, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
