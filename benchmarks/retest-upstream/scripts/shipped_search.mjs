#!/usr/bin/env node
/**
 * Shipped ClawQL document search: memory_recall + read_around.
 * Uses the product Effect facades, not a custom ranker.
 */
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { executeMemoryIngestEffect } from "clawql-memory/ingest/ingest";
import { executeMemoryRecallEffect } from "clawql-memory/recall/recall";
import { executeReadAroundEffect } from "clawql-memory/recall/read-around";

const vault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
if (!vault) {
  console.error("CLAWQL_OBSIDIAN_VAULT_PATH is required");
  process.exit(2);
}

const cmd = process.argv[2];

function run(effect) {
  return Effect.runPromise(effect);
}

async function ingestDir(mdDir) {
  mkdirSync(join(vault, "Memory"), { recursive: true });
  const files = readdirSync(mdDir).filter((f) => f.endsWith(".md"));
  const out = [];
  for (const file of files) {
    const title = file.replace(/\.md$/, "");
    const insights = readFileSync(join(mdDir, file), "utf8");
    const result = await run(
      executeMemoryIngestEffect({
        title,
        type: "context",
        insights,
        append: false,
      }),
    );
    out.push({ title, ok: result?.ok !== false, path: result?.path ?? null, error: result?.error ?? null });
  }
  return out;
}

async function search(query, limit = 10) {
  const recall = await run(
    executeMemoryRecallEffect({
      query,
      limit,
      maxDepth: 2,
    }),
  );
  const hits = recall.hits ?? recall.results ?? [];
  const expanded = [];
  for (const hit of hits.slice(0, limit)) {
    const around = await run(
      executeReadAroundEffect(vault, {
        path: hit.path,
        chunkText: hit.snippet,
        tokenBudget: 1200,
      }),
    );
    expanded.push({
      path: hit.path,
      score: hit.score,
      reason: hit.reason,
      snippet: hit.snippet,
      section_id: around.section_id ?? null,
      section_title: around.title ?? null,
      section: around.content ?? null,
      read_around_ok: around.ok !== false,
    });
  }
  return {
    ok: recall.ok !== false,
    query,
    sourcesUsed: recall.sourcesUsed ?? null,
    vaultRanker: recall.vaultRanker ?? null,
    error: recall.error ?? null,
    hits: expanded,
  };
}

if (cmd === "ingest") {
  const mdDir = process.argv[3];
  const result = await ingestDir(mdDir);
  process.stdout.write(JSON.stringify({ ingested: result }, null, 2));
} else if (cmd === "search") {
  const query = process.argv[3];
  const result = await search(query);
  process.stdout.write(JSON.stringify(result, null, 2));
} else if (cmd === "batch") {
  const spec = JSON.parse(readFileSync(process.argv[3], "utf8"));
  const rows = [];
  for (const item of spec) {
    rows.push(await search(item.query, item.limit ?? 10));
  }
  const outPath = process.argv[4];
  if (outPath) writeFileSync(outPath, JSON.stringify(rows, null, 2));
  else process.stdout.write(JSON.stringify(rows, null, 2));
} else {
  console.error("usage: shipped_search.mjs ingest <mdDir> | search <query> | batch <queries.json> [out.json]");
  process.exit(2);
}
